#!/bin/sh
# Creates the event topics and applies their limits (ADR-0007, section 6). Safe to repeat: it never deletes a
# topic or a message, except those that a lower limit makes too old.
set -eu

bin=/opt/kafka/bin
broker=kafka:19092

# topic NAME PARTITIONS BYTES_PER_PARTITION
topic() {
  # LogAppendTime: the broker sets the time that retention uses, so another machine's wrong clock changes nothing.
  settings="retention.ms=604800000 retention.bytes=$3 segment.bytes=67108864 cleanup.policy=delete max.message.bytes=1048588 message.timestamp.type=LogAppendTime"
  create=""
  alter=""
  for setting in $settings; do
    create="$create --config $setting"
    alter="$alter${alter:+,}$setting"
  done
  # The settings are words without spaces.
  # shellcheck disable=SC2086
  "$bin/kafka-topics.sh" --bootstrap-server "$broker" --create --if-not-exists \
    --topic "$1" --partitions "$2" --replication-factor 1 $create
  # --if-not-exists leaves an existing topic as it is, so its limits are set again.
  "$bin/kafka-configs.sh" --bootstrap-server "$broker" --alter --topic "$1" --add-config "$alter"
}

# 7 days, and at most 3 x 256 MiB of events and 64 MiB of dead letters, plus one segment each.
topic "$KAFKA_TOPIC_EVENTS" 3 268435456
topic "$KAFKA_TOPIC_DEAD_LETTER" 1 67108864
"$bin/kafka-topics.sh" --bootstrap-server "$broker" --describe --topic "$KAFKA_TOPIC_EVENTS|$KAFKA_TOPIC_DEAD_LETTER"
