package envelope

// The serialization the content hash covers (ADR-0006, section 5): RFC 8785, the JSON Canonicalization
// Scheme, except that numbers keep the literal text the producer sent. It mirrors canonical.ts.
//
// encoding/json cannot be used: it escapes <, > and & by default, and U+2028 and U+2029 always.

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"unicode/utf16"
	"unicode/utf8"
)

// member is a name and its value: a node of the tree, or, when node is none, the string text. When node is
// serialized, the value is the bytes given to appendMembers. Objects of many members allocate one member
// each, so it stays small.
type member struct {
	name string
	node int32
	text string
}

// serialized marks a member whose value was written already.
const serialized int32 = -2

// compareUTF16 orders strings by their UTF-16 code units, as RFC 8785 requires. Ordering by UTF-8 bytes
// differs once a string has a character above U+FFFF. It does not allocate: sorting a large object
// compares names many times.
func compareUTF16(a, b string) int {
	for a != "" && b != "" {
		ra, na := utf8.DecodeRuneInString(a)
		rb, nb := utf8.DecodeRuneInString(b)
		if ra != rb {
			// The strings hold no surrogate code points, so equal first units mean two characters above
			// U+FFFF with the same high surrogate, decided by the low one.
			if ha, hb := firstUnit(ra), firstUnit(rb); ha != hb {
				return cmp.Compare(ha, hb)
			}
			return cmp.Compare(secondUnit(ra), secondUnit(rb))
		}
		a, b = a[na:], b[nb:]
	}
	return cmp.Compare(len(a), len(b))
}

// firstUnit is a character's first UTF-16 code unit: itself, or its high surrogate.
func firstUnit(r rune) rune {
	if r >= 0x10000 {
		high, _ := utf16.EncodeRune(r)
		return high
	}
	return r
}

// secondUnit is the low surrogate of a character above U+FFFF.
func secondUnit(r rune) rune {
	_, low := utf16.EncodeRune(r)
	return low
}

// appendString writes a JSON string as ECMAScript's JSON.stringify does: `"` and `\` escaped, U+0008,
// U+0009, U+000A, U+000C and U+000D as `\b \t \n \f \r`, other characters below U+0020 as lowercase
// `\u00xx`, and everything else as itself.
func appendString(out []byte, value string) []byte {
	const hexDigits = "0123456789abcdef"
	out = append(out, '"')
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch c {
		case '"':
			out = append(out, '\\', '"')
		case '\\':
			out = append(out, '\\', '\\')
		case '\b':
			out = append(out, '\\', 'b')
		case '\t':
			out = append(out, '\\', 't')
		case '\n':
			out = append(out, '\\', 'n')
		case '\f':
			out = append(out, '\\', 'f')
		case '\r':
			out = append(out, '\\', 'r')
		default:
			if c < 0x20 {
				out = append(out, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0xf])
			} else {
				out = append(out, c)
			}
		}
	}
	return append(out, '"')
}

// appendMembers writes an object with its members sorted by name. A member whose node is serialized is
// written as written.
func (t *tree) appendMembers(out []byte, members []member, written []byte) []byte {
	slices.SortFunc(members, func(a, b member) int { return compareUTF16(a.name, b.name) })
	out = append(out, '{')
	for i, m := range members {
		if i > 0 {
			out = append(out, ',')
		}
		out = appendString(out, m.name)
		out = append(out, ':')
		if m.node == serialized {
			out = append(out, written...)
		} else if m.node == none {
			out = appendString(out, m.text)
		} else {
			out = t.appendNode(out, m.node)
		}
	}
	return append(out, '}')
}

// appendNode writes one value of the tree canonically. The tree has passed the JSON rules, so it holds no
// lone surrogate, truncated container or repeated name. Containers are at most 32 deep, which bounds the
// recursion.
func (t *tree) appendNode(out []byte, i int32) []byte {
	n := t.node(i)
	switch n.kind {
	case kindObject:
		// Small objects keep their members on the stack; larger ones are allocated once, at their size.
		var small [8]member
		members := small[:0]
		if count := t.memberCount(i); count > len(small) {
			members = make([]member, 0, count)
		}
		for name, value := range t.members(i) {
			members = append(members, member{name: t.text(name), node: value})
		}
		return t.appendMembers(out, members, nil)
	case kindArray:
		out = append(out, '[')
		first := true
		for item := range t.children(i) {
			if !first {
				out = append(out, ',')
			}
			first = false
			out = t.appendNode(out, item)
		}
		return append(out, ']')
	case kindString:
		return appendString(out, t.text(i))
	default:
		// Numbers keep their literal text; true, false and null are written as they are.
		return append(out, t.raw(i)...)
	}
}

// memberCount counts an object's members.
func (t *tree) memberCount(i int32) int {
	count := 0
	for range t.members(i) {
		count++
	}
	return count
}

// contentHash is the lowercase hex SHA-256 of the canonical serialization.
func contentHash(canonical []byte) string {
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:])
}
