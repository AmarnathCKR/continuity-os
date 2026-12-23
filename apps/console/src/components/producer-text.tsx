import { splitUnseen } from "../client/exact-json.ts";

/**
 * Text that an event's producer chose. It is untrusted: shown as text only, never as a link or as HTML, even
 * if it looks like an address (ADR-0008, section 7). `bdi` keeps right-to-left text from reordering what is
 * around it. Characters that cannot be seen are named in a box, which no text can imitate.
 */
export function ProducerText({ children }: { children: string }) {
  return (
    <bdi className="break-all">
      {splitUnseen(children).map((part, index) =>
        index % 2 === 1 ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text have no other identity
            key={index}
            title="A character that cannot be seen"
            className="mx-0.5 rounded border border-amber-300 bg-amber-50 px-1 text-xs text-amber-900"
          >
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </bdi>
  );
}
