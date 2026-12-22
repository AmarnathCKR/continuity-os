// Code generated from packages/event-schema/data/format-characters.json. DO NOT EDIT.
// TestFormatCharactersMatchTheSharedList fails if the two differ; it prints the replacement.

package envelope

// formatCharactersUnicodeVersion is the Unicode version the shared list came from.
const formatCharactersUnicodeVersion = "17.0"

// formatCharacters are the Unicode format characters (category Cf), as inclusive ranges, that plain
// text excludes (ADR-0006, section 2).
var formatCharacters = [][2]rune{
	{0x00AD, 0x00AD},
	{0x0600, 0x0605},
	{0x061C, 0x061C},
	{0x06DD, 0x06DD},
	{0x070F, 0x070F},
	{0x0890, 0x0891},
	{0x08E2, 0x08E2},
	{0x180E, 0x180E},
	{0x200B, 0x200F},
	{0x202A, 0x202E},
	{0x2060, 0x2064},
	{0x2066, 0x206F},
	{0xFEFF, 0xFEFF},
	{0xFFF9, 0xFFFB},
	{0x110BD, 0x110BD},
	{0x110CD, 0x110CD},
	{0x13430, 0x1343F},
	{0x1BCA0, 0x1BCA3},
	{0x1D173, 0x1D17A},
	{0xE0001, 0xE0001},
	{0xE0020, 0xE007F},
}
