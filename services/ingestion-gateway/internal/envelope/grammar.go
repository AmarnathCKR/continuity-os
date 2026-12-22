package envelope

// The attribute grammars of ADR-0006, section 2, one function per grammar in
// packages/event-schema/src/grammar.ts.

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func isExcludedFromPlainText(r rune) bool {
	if r <= 0x1f || (r >= 0x7f && r <= 0x9f) || r == 0x2028 || r == 0x2029 {
		return true
	}
	for _, span := range formatCharacters {
		if r >= span[0] && r <= span[1] {
			return true
		}
	}
	return false
}

// isPlainText reports whether value is min to max code points with no control, format, line or
// paragraph separator characters.
func isPlainText(value string, minLength, maxLength int) bool {
	length := 0
	for _, r := range value {
		if isExcludedFromPlainText(r) {
			return false
		}
		length++
		if length > maxLength {
			return false
		}
	}
	return length >= minLength
}

var (
	canonicalUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	eventType     = regexp.MustCompile(`^[a-z0-9._-]{1,128}$`)
	traceparent   = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$`)
	allZeros      = regexp.MustCompile(`^0+$`)
	scheme        = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*$`)
	uriCharacters = regexp.MustCompile(`^[A-Za-z0-9\-._~!$&'()*+,;=:@/?#\[\]%]*$`)
	ipLiteral     = regexp.MustCompile(`^(?:[0-9A-Fa-f:.]+|v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+)$`)
	port          = regexp.MustCompile(`^:[0-9]*$`)
	integer       = regexp.MustCompile(`^-?(?:0|[1-9][0-9]*)$`)
)

func isCanonicalUUID(value string) bool { return canonicalUUID.MatchString(value) }

func isEventType(value string) bool {
	return eventType.MatchString(value) && strings.Contains(value, ".")
}

// isTraceparent reports a W3C Trace Context version 00 header whose trace and parent IDs are not all
// zeros.
func isTraceparent(value string) bool {
	match := traceparent.FindStringSubmatch(value)
	return match != nil && !allZeros.MatchString(match[1]) && !allZeros.MatchString(match[2])
}

// isURIReference checks the structure of a URI-reference (RFC 3986), or of an absolute URI when absolute
// is set, as isUriReference in grammar.ts does. It is not a URL parser, and must not be replaced by one.
func isURIReference(value string, absolute bool) bool {
	if !uriCharacters.MatchString(value) || hasBadPercent(value) {
		return false
	}
	if strings.Count(value, "#") > 1 {
		return false
	}
	rest := value
	delimiter := strings.IndexAny(rest, "/?#")
	colon := strings.IndexByte(rest, ':')
	if colon >= 0 && (delimiter < 0 || colon < delimiter) {
		if !scheme.MatchString(rest[:colon]) {
			return false
		}
		rest = rest[colon+1:]
	} else if absolute {
		return false
	}
	if !strings.HasPrefix(rest, "//") {
		return !strings.ContainsAny(rest, "[]")
	}
	authority, after := rest[2:], ""
	if end := strings.IndexAny(authority, "/?#"); end >= 0 {
		authority, after = authority[:end], authority[end:]
	}
	if strings.ContainsAny(after, "[]") {
		return false
	}
	at := strings.IndexByte(authority, '@')
	if at != strings.LastIndexByte(authority, '@') {
		return false
	}
	if strings.ContainsAny(authority[:at+1], "[]") {
		return false
	}
	hostAndPort := authority[at+1:]
	var rest2 string
	if strings.HasPrefix(hostAndPort, "[") {
		closing := strings.IndexByte(hostAndPort, ']')
		if closing < 0 || !ipLiteral.MatchString(hostAndPort[1:closing]) {
			return false
		}
		rest2 = hostAndPort[closing+1:]
	} else {
		host := hostAndPort
		rest2 = ""
		if portStart := strings.IndexByte(hostAndPort, ':'); portStart >= 0 {
			host, rest2 = hostAndPort[:portStart], hostAndPort[portStart:]
		}
		if strings.ContainsAny(host, "[]") {
			return false
		}
	}
	return rest2 == "" || port.MatchString(rest2)
}

// hasBadPercent reports a % that is not followed by two hex digits.
func hasBadPercent(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] != '%' {
			continue
		}
		if i+2 >= len(value) || !isHex(value[i+1]) || !isHex(value[i+2]) {
			return true
		}
	}
	return false
}

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// The UTC range PostgreSQL and both validators accept: 0001-01-01T00:00:00Z to 9999-12-31T23:59:59.999999Z,
// in microseconds since the epoch.
const (
	firstUTCMicros int64 = -62_135_596_800_000_000
	lastUTCMicros  int64 = 253_402_300_799_999_999
)

// parseTime reads `YYYY-MM-DDTHH:MM:SS[.fraction]` then `Z` or `±HH:MM`, with uppercase `T` and `Z`, a
// real calendar date and seconds 00 to 59, and returns microseconds since the epoch in UTC. Digits beyond
// microseconds are dropped, not rounded. It fails outside years 0001 to 9999 once converted to UTC.
func parseTime(value string) (int64, bool) {
	// The fixed part is 19 bytes; the zone is at least 1.
	if len(value) < 20 {
		return 0, false
	}
	digits := func(s string) (int, bool) {
		n := 0
		for _, c := range []byte(s) {
			if c < '0' || c > '9' {
				return 0, false
			}
			n = n*10 + int(c-'0')
		}
		return n, true
	}
	if value[4] != '-' || value[7] != '-' || value[10] != 'T' || value[13] != ':' || value[16] != ':' {
		return 0, false
	}
	year, ok1 := digits(value[0:4])
	month, ok2 := digits(value[5:7])
	day, ok3 := digits(value[8:10])
	hour, ok4 := digits(value[11:13])
	minute, ok5 := digits(value[14:16])
	second, ok6 := digits(value[17:19])
	if !(ok1 && ok2 && ok3 && ok4 && ok5 && ok6) {
		return 0, false
	}
	rest := value[19:]
	fraction := ""
	if strings.HasPrefix(rest, ".") {
		end := 1
		for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
			end++
		}
		fraction = rest[1:end]
		if len(fraction) < 1 || len(fraction) > 9 {
			return 0, false
		}
		rest = rest[end:]
	}
	offsetMinutes := 0
	switch {
	case rest == "Z":
	case len(rest) == 6 && (rest[0] == '+' || rest[0] == '-') && rest[3] == ':':
		oh, okh := digits(rest[1:3])
		om, okm := digits(rest[4:6])
		if !okh || !okm || oh > 23 || om > 59 {
			return 0, false
		}
		offsetMinutes = oh*60 + om
		if rest[0] == '-' {
			offsetMinutes = -offsetMinutes
		}
	default:
		return 0, false
	}
	// There is no year zero, even one that converts to year 0001 in UTC: the stored event keeps the
	// producer's text, and PostgreSQL refuses to read year zero.
	if year == 0 || month < 1 || month > 12 || day < 1 || day > daysIn(year, month) ||
		hour > 23 || minute > 59 || second > 59 {
		return 0, false
	}
	seconds := time.Date(year, time.Month(month), day, hour, minute, second, 0, time.UTC).Unix()
	seconds -= int64(offsetMinutes) * 60
	micros, _ := strconv.Atoi((fraction + "000000")[:6])
	epochMicros := seconds*1_000_000 + int64(micros)
	if epochMicros < firstUTCMicros || epochMicros > lastUTCMicros {
		return 0, false
	}
	return epochMicros, true
}

func daysIn(year, month int) int {
	switch month {
	case 2:
		if (year%4 == 0 && year%100 != 0) || year%400 == 0 {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	default:
		return 31
	}
}

// formatUTCMicros writes microseconds since the epoch as `YYYY-MM-DDTHH:MM:SS.ffffffZ`.
func formatUTCMicros(epochMicros int64) string {
	return time.UnixMicro(epochMicros).UTC().Format("2006-01-02T15:04:05.000000Z")
}

// integerLiteral reads a JSON integer literal with no fraction or exponent, between minimum and maximum.
func integerLiteral(text string, minimum, maximum int64) (int64, bool) {
	if !integer.MatchString(text) || len(text) > 11 {
		return 0, false
	}
	value, err := strconv.ParseInt(text, 10, 64)
	if err != nil || value < minimum || value > maximum {
		return 0, false
	}
	return value, true
}

// isAllowedNumber is the number rule: at most 32 characters, and an exponent, if any, between -20 and 20
// (ADR-0006, section 3). Leading zeros in the exponent are allowed. text is a valid JSON number. It runs
// for every number in an event, so it neither allocates nor uses a regular expression.
func isAllowedNumber(text []byte) bool {
	if len(text) > 32 {
		return false
	}
	e := -1
	for i, c := range text {
		if c == 'e' || c == 'E' {
			e = i
			break
		}
	}
	if e < 0 {
		return true
	}
	digits := text[e+1:]
	if len(digits) > 0 && (digits[0] == '+' || digits[0] == '-') {
		digits = digits[1:]
	}
	for len(digits) > 1 && digits[0] == '0' {
		digits = digits[1:]
	}
	if len(digits) > 2 {
		return false
	}
	n := 0
	for _, c := range digits {
		n = n*10 + int(c-'0')
	}
	return n <= 20
}

// codePointLength counts Unicode code points.
func codePointLength(value string) int { return utf8.RuneCountInString(value) }
