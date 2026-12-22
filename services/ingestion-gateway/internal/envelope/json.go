package envelope

// A strict JSON parser over UTF-8 bytes (RFC 8259), mirroring packages/event-schema/src/json.ts.

import (
	"errors"
	"iter"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// errSyntax marks input that is not JSON. It fails the whole request.
var errSyntax = errors.New("not valid JSON")

type kind uint8

const (
	kindObject kind = iota + 1
	kindArray
	kindString
	kindNumber
	kindTrue
	kindFalse
	kindNull
)

// node is one JSON value. Nodes live in one slice, and a container's children are a chain of first-child
// and next-sibling links, so a tree costs 20 bytes per value and nothing more per container. For an
// object the chain alternates member name and member value.
type node struct {
	kind kind
	// A container deeper than the tree's depth limit: its syntax was checked, its children not kept.
	truncated bool
	// For strings and member names: a \u0000 escape, or a surrogate escape without its pair.
	hasNul, loneSurrogate bool
	// The value's bytes are src[start:end].
	start, end int32
	// The first child and the next sibling, or none.
	first, next int32
}

const none int32 = -1

// tree is one parsed event.
type tree struct {
	src   []byte
	nodes []node
}

// The root is always node 0.
const root int32 = 0

func (t *tree) node(i int32) *node { return &t.nodes[i] }

// children yields a container's children in document order: for an object, each member's name and then
// its value.
func (t *tree) children(i int32) iter.Seq[int32] {
	return func(yield func(int32) bool) {
		for child := t.nodes[i].first; child != none; child = t.nodes[child].next {
			if !yield(child) {
				return
			}
		}
	}
}

// members yields an object's member names and values, in document order.
func (t *tree) members(i int32) iter.Seq2[int32, int32] {
	return func(yield func(int32, int32) bool) {
		for name := t.nodes[i].first; name != none; {
			value := t.nodes[name].next
			if !yield(name, value) {
				return
			}
			name = t.nodes[value].next
		}
	}
}

// raw returns a value's bytes as written.
func (t *tree) raw(i int32) []byte {
	n := t.nodes[i]
	return t.src[n.start:n.end]
}

// text decodes a string node. Only call it for strings without a lone surrogate: Go strings cannot hold
// one, and the validator rejects such strings before reading them.
func (t *tree) text(i int32) string {
	return decodeString(t.raw(i))
}

// scanner reads JSON over bytes that are already known to be valid UTF-8.
type scanner struct {
	src []byte
	pos int
	// When positive, skipValue counts the values and member names at depth keepDepth or less: the nodes
	// parseTree will keep for the same bytes, so it can allocate them once.
	keepDepth, kept int
}

func (s *scanner) peek() int {
	if s.pos < len(s.src) {
		return int(s.src[s.pos])
	}
	return -1
}

func (s *scanner) skipWhitespace() {
	for s.pos < len(s.src) {
		switch s.src[s.pos] {
		case ' ', '\t', '\n', '\r':
			s.pos++
		default:
			return
		}
	}
}

func (s *scanner) expect(b byte) error {
	if s.peek() != int(b) {
		return errSyntax
	}
	s.pos++
	return nil
}

// scanString reads a string starting at its opening quote, reporting a \u0000 escape and a lone
// surrogate escape, as the TypeScript parser does.
func (s *scanner) scanString() (hasNul, lone bool, err error) {
	s.pos++
	for {
		c := s.peek()
		switch {
		case c < 0:
			return false, false, errSyntax
		case c < 0x20:
			return false, false, errSyntax
		case c == '"':
			s.pos++
			return hasNul, lone, nil
		case c != '\\':
			s.pos++
			continue
		}
		s.pos++
		switch s.peek() {
		case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
			s.pos++
		case 'u':
			s.pos++
			unit, ok := s.hex4()
			if !ok {
				return false, false, errSyntax
			}
			if unit == 0 {
				hasNul = true
			}
			if unit >= 0xd800 && unit <= 0xdbff && s.peek() == '\\' {
				save := s.pos
				s.pos++
				if s.peek() == 'u' {
					s.pos++
					if low, ok := s.hex4(); ok && low >= 0xdc00 && low <= 0xdfff {
						continue
					}
				}
				s.pos = save
			}
			if unit >= 0xd800 && unit <= 0xdfff {
				lone = true
			}
		default:
			return false, false, errSyntax
		}
	}
}

func (s *scanner) hex4() (rune, bool) {
	if s.pos+4 > len(s.src) {
		return 0, false
	}
	var unit rune
	for _, c := range s.src[s.pos : s.pos+4] {
		var digit byte
		switch {
		case c >= '0' && c <= '9':
			digit = c - '0'
		case c >= 'a' && c <= 'f':
			digit = c - 'a' + 10
		case c >= 'A' && c <= 'F':
			digit = c - 'A' + 10
		default:
			return 0, false
		}
		unit = unit*16 + rune(digit)
	}
	s.pos += 4
	return unit, true
}

func isDigit(c int) bool { return c >= '0' && c <= '9' }

func (s *scanner) scanNumber() error {
	if s.peek() == '-' {
		s.pos++
	}
	switch {
	case s.peek() == '0':
		s.pos++
	case isDigit(s.peek()):
		for isDigit(s.peek()) {
			s.pos++
		}
	default:
		return errSyntax
	}
	if s.peek() == '.' {
		s.pos++
		if !isDigit(s.peek()) {
			return errSyntax
		}
		for isDigit(s.peek()) {
			s.pos++
		}
	}
	if s.peek() == 'e' || s.peek() == 'E' {
		s.pos++
		if s.peek() == '+' || s.peek() == '-' {
			s.pos++
		}
		if !isDigit(s.peek()) {
			return errSyntax
		}
		for isDigit(s.peek()) {
			s.pos++
		}
	}
	return nil
}

func (s *scanner) scanWord(word string) bool {
	if len(s.src)-s.pos < len(word) || string(s.src[s.pos:s.pos+len(word)]) != word {
		return false
	}
	s.pos += len(word)
	return true
}

// scanScalar reads a string, number or literal.
func (s *scanner) scanScalar() (kind, bool, bool, error) {
	switch c := s.peek(); {
	case c == '"':
		hasNul, lone, err := s.scanString()
		return kindString, hasNul, lone, err
	case c == '-' || isDigit(c):
		return kindNumber, false, false, s.scanNumber()
	case s.scanWord("true"):
		return kindTrue, false, false, nil
	case s.scanWord("false"):
		return kindFalse, false, false, nil
	case s.scanWord("null"):
		return kindNull, false, false, nil
	}
	return 0, false, false, errSyntax
}

// skipValue checks the syntax of one value of any depth and moves past it. It holds one byte per open
// container, so depth costs no more than the input.
func (s *scanner) skipValue() error {
	var open []byte
	afterValue := false
	for {
		s.skipWhitespace()
		if len(open) > 0 {
			closing := byte(']')
			if open[len(open)-1] == '{' {
				closing = '}'
			}
			if s.peek() == int(closing) {
				s.pos++
				open = open[:len(open)-1]
				if len(open) == 0 {
					return nil
				}
				afterValue = true
				continue
			}
			if afterValue {
				if err := s.expect(','); err != nil {
					return err
				}
				s.skipWhitespace()
			}
			if open[len(open)-1] == '{' {
				if err := s.scanKey(); err != nil {
					return err
				}
				if len(open) < s.keepDepth {
					s.kept++
				}
			}
		}
		if len(open) < s.keepDepth {
			s.kept++
		}
		if c := s.peek(); c == '{' || c == '[' {
			open = append(open, byte(c))
			s.pos++
			afterValue = false
			continue
		}
		if _, _, _, err := s.scanScalar(); err != nil {
			return err
		}
		if len(open) == 0 {
			return nil
		}
		afterValue = true
	}
}

// scanKey reads a member name and its colon.
func (s *scanner) scanKey() error {
	if s.peek() != '"' {
		return errSyntax
	}
	if _, _, err := s.scanString(); err != nil {
		return err
	}
	s.skipWhitespace()
	if err := s.expect(':'); err != nil {
		return err
	}
	s.skipWhitespace()
	return nil
}

// frame is a container being parsed: its node and its last child so far.
type frame struct {
	index, last int32
}

// parseTree builds the tree of one value whose syntax is already known to be valid. Containers deeper
// than maxDepth, where the value itself is depth 1, are kept as empty, truncated nodes. capacity is how
// many nodes to allocate at once; growing the slice instead would allocate about five times its size.
func parseTree(src []byte, maxDepth, capacity int) (*tree, error) {
	t := &tree{src: src, nodes: make([]node, 0, capacity)}
	s := &scanner{src: src}
	var stack []frame
	add := func(n node) int32 {
		n.first, n.next = none, none
		t.nodes = append(t.nodes, n)
		return int32(len(t.nodes) - 1)
	}
	// attach links a finished value into the open container, if any, as its last child. Siblings finish
	// in document order, so the chain is in document order.
	attach := func(i int32) {
		if len(stack) == 0 {
			return
		}
		top := &stack[len(stack)-1]
		if top.last == none {
			t.nodes[top.index].first = i
		} else {
			t.nodes[top.last].next = i
		}
		top.last = i
	}
	afterValue := false
	for {
		s.skipWhitespace()
		if len(stack) > 0 {
			top := &stack[len(stack)-1]
			isObject := t.nodes[top.index].kind == kindObject
			closing := ']'
			if isObject {
				closing = '}'
			}
			if s.peek() == int(closing) {
				s.pos++
				t.nodes[top.index].end = int32(s.pos)
				finished := top.index
				stack = stack[:len(stack)-1]
				if len(stack) == 0 {
					break
				}
				attach(finished)
				afterValue = true
				continue
			}
			if afterValue {
				if err := s.expect(','); err != nil {
					return nil, err
				}
				s.skipWhitespace()
			}
			if isObject {
				if s.peek() != '"' {
					return nil, errSyntax
				}
				start := s.pos
				hasNul, lone, err := s.scanString()
				if err != nil {
					return nil, err
				}
				attach(add(node{kind: kindString, start: int32(start), end: int32(s.pos), hasNul: hasNul, loneSurrogate: lone}))
				s.skipWhitespace()
				if err := s.expect(':'); err != nil {
					return nil, err
				}
				s.skipWhitespace()
			}
		}
		start := s.pos
		if c := s.peek(); c == '{' || c == '[' {
			k := kindArray
			if c == '{' {
				k = kindObject
			}
			if len(stack) >= maxDepth {
				if err := s.skipValue(); err != nil {
					return nil, err
				}
				i := add(node{kind: k, truncated: true, start: int32(start), end: int32(s.pos)})
				if len(stack) == 0 {
					break
				}
				attach(i)
				afterValue = true
				continue
			}
			s.pos++
			stack = append(stack, frame{index: add(node{kind: k, start: int32(start)}), last: none})
			afterValue = false
			continue
		}
		k, hasNul, lone, err := s.scanScalar()
		if err != nil {
			return nil, err
		}
		i := add(node{kind: k, start: int32(start), end: int32(s.pos), hasNul: hasNul, loneSurrogate: lone})
		if len(stack) == 0 {
			break
		}
		attach(i)
		afterValue = true
	}
	s.skipWhitespace()
	if s.pos != len(src) {
		return nil, errSyntax
	}
	return t, nil
}

// decodeString unescapes a string's bytes, quotes included. The bytes must be valid JSON without a lone
// surrogate escape.
func decodeString(quoted []byte) string {
	return string(decodeBytes(quoted))
}

// decodeBytes unescapes a string's bytes, quotes included, as decodeString does. Without an escape it
// returns the bytes inside the quotes, with no copy.
func decodeBytes(quoted []byte) []byte {
	body := quoted[1 : len(quoted)-1]
	escape := -1
	for i, c := range body {
		if c == '\\' {
			escape = i
			break
		}
	}
	if escape < 0 {
		return body
	}
	out := make([]byte, 0, len(body))
	out = append(out, body[:escape]...)
	for i := escape; i < len(body); {
		c := body[i]
		if c != '\\' {
			out = append(out, c)
			i++
			continue
		}
		switch body[i+1] {
		case 'b':
			out = append(out, '\b')
		case 'f':
			out = append(out, '\f')
		case 'n':
			out = append(out, '\n')
		case 'r':
			out = append(out, '\r')
		case 't':
			out = append(out, '\t')
		case 'u':
			unit := hexValue(body[i+2 : i+6])
			if utf16.IsSurrogate(unit) && i+12 <= len(body) && body[i+6] == '\\' && body[i+7] == 'u' {
				low := hexValue(body[i+8 : i+12])
				out = utf8.AppendRune(out, utf16.DecodeRune(unit, low))
				i += 12
				continue
			}
			out = utf8.AppendRune(out, unit)
			i += 6
			continue
		default:
			out = append(out, body[i+1])
		}
		i += 2
	}
	return out
}

func hexValue(digits []byte) rune {
	v, _ := strconv.ParseUint(string(digits), 16, 16)
	return rune(v)
}
