package engine

import (
	"bytes"
	"encoding/json"
	"math/big"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Paths into an event's data, as the contract stores them (ADR-0013, section 2).
var pathPattern = regexp.MustCompile(`^data(\.[A-Za-z0-9_-]{1,64}){1,8}$`)

func validPath(path string) bool { return pathPattern.MatchString(path) }

const maxKeyLength = 256

// A JSON number's integer digits, fraction digits and exponent digits. A 64-bit integer has at most 19
// digits. Trailing fraction zeros, which jsonb keeps, and a small exponent are still the same integer.
var numberPattern = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE][+-]?([0-9]+))?$`)

const (
	maxIntegerDigits  = 40
	maxFractionDigits = 1_000
	// big.Rat refuses exponents from 10^7 itself, but builds 10^1000000 in about 23 ms.
	maxExponentDigits = 2
)

var (
	minKey = big.NewInt(-1 << 63)
	maxKey = new(big.Int).SetUint64(1<<63 - 1)
)

// KeyAt returns the key at a path such as `data.orderId`, encoded with its type and exact value, or false
// when it is missing (ADR-0014, section 4):
//
//   - a string of 1 to 256 characters is `s:` and the string;
//   - an integer in the signed 64-bit range is `i:` and its decimal digits, so 7, 7.0 and 7e0 are one key;
//   - anything else, or no value, is missing.
//
// So `7` and `"7"` are different keys, and no large integer is rounded. The encoding is only ever hashed,
// never stored or shown. The data is read as a stream of tokens: values beside the path are skipped, and no
// object or array is built, so the cost is linear in the data whatever its shape.
func KeyAt(data json.RawMessage, path string) (string, bool) {
	if !validPath(path) {
		return "", false
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	for _, segment := range strings.Split(path, ".")[1:] {
		if !enterMember(decoder, segment) {
			return "", false
		}
	}
	token, err := decoder.Token()
	if err != nil {
		return "", false
	}
	switch v := token.(type) {
	case string:
		if n := utf8.RuneCountInString(v); n < 1 || n > maxKeyLength {
			return "", false
		}
		return "s:" + v, true
	case json.Number:
		return integerKey(v.String())
	default:
		// An object, an array, a boolean or null.
		return "", false
	}
}

// enterMember reads an object's opening brace and its members up to the one named, leaving the decoder at
// that member's value. False if the next value is not an object or has no such member.
func enterMember(decoder *json.Decoder, name string) bool {
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return false
	}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return false
		}
		if key == name {
			return true
		}
		if !skipValue(decoder) {
			return false
		}
	}
	return false
}

// skipValue reads one value, of any depth, without building it.
func skipValue(decoder *json.Decoder) bool {
	depth := 0
	for {
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		switch token {
		case json.Delim('{'), json.Delim('['):
			depth++
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
		if depth == 0 {
			return true
		}
	}
}

func integerKey(text string) (string, bool) {
	// Bounded before parsing, so that no number text costs more than its length.
	match := numberPattern.FindStringSubmatch(text)
	if match == nil || len(match[1]) > maxIntegerDigits || len(match[2]) > maxFractionDigits ||
		len(match[3]) > maxExponentDigits {
		return "", false
	}
	exact, ok := new(big.Rat).SetString(text)
	if !ok || !exact.IsInt() {
		return "", false
	}
	integer := exact.Num()
	if integer.Cmp(minKey) < 0 || integer.Cmp(maxKey) > 0 {
		return "", false
	}
	return "i:" + integer.String(), true
}
