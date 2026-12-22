import { z } from "zod";

/** What the events API returns (ADR-0006, section 9). The operations in events.ts share these types. */
const attributes = {
  specversion: z.literal("1.0"),
  id: z.string().describe("The producer's event ID"),
  source: z.string(),
  type: z.string(),
  time: z.string().describe("As the producer sent it, in any offset"),
  correlationid: z.string(),
  datacontenttype: z.string().optional(),
  subject: z.string().optional(),
  dataschema: z.string().optional(),
  causationid: z.string().optional(),
  traceparent: z.string().optional(),
  tracestate: z.string().optional(),
  sequence: z.string().optional(),
  tenantid: z.uuid(),
  projectid: z.uuid(),
  systemid: z.uuid(),
  environmentid: z.uuid(),
  serviceid: z.uuid().optional(),
  cosrecordid: z.uuid().describe("The record ID"),
  cosreceivedtime: z.iso.datetime().describe("When the gateway received it"),
  cosclockskew: z
    .boolean()
    .describe("`time` and the receipt time differ by more than allowed"),
};
// The producer's own extension attributes. In a list this also means that `data`, an object, is refused.
const extension = z.union([z.string(), z.boolean(), z.number()]);

export const listedEvent = z.object(attributes).catchall(extension).meta({
  id: "ListedEvent",
  description:
    "An event as CloudEvents 1.0 JSON, without `data`. Every value but the `cos` attributes and the scope comes from the producer: show it as text only.",
});

const event = z
  .object({
    ...attributes,
    // Not a record: that would drop a member named __proto__.
    data: z
      .unknown()
      .meta({ type: "object", additionalProperties: true })
      .describe(
        "Untrusted application data. Numbers are exact, and can be larger or more precise than a JavaScript number.",
      ),
  })
  .catchall(extension)
  .meta({ id: "Event", description: "An event as CloudEvents 1.0 JSON." });

export const correlation = z
  .object({
    environmentId: z.uuid(),
    correlationId: z.string(),
    firstEventTime: z.iso.datetime(),
    lastEventTime: z.iso.datetime(),
    eventCount: z.int().min(1),
    latestType: z.string(),
    latestRecordId: z.uuid(),
  })
  .meta({ id: "Correlation" });

export const eventDetail = z.object({
  event,
  credentialId: z
    .uuid()
    .describe("The agent credential that accepted the event"),
});

export type ListedEvent = z.infer<typeof listedEvent>;
export type EventDetail = z.infer<typeof eventDetail>;
export type Correlation = z.infer<typeof correlation>;
