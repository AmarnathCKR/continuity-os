package gateway

import (
	"context"
	"maps"
	"net/http"
	"testing"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// Every request to the ingestion route is counted, also those refused before the Ingester. Listing every
// series shows that no attribute holds an ID, an address or a token.
func TestEveryIngestionRequestIsCounted(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.RequestsPerAddressPerMinute = 5 })
	h.post(t, bearer(validToken), nil)
	h.post(t, bearer("not-a-token"), nil)
	h.post(t, bearer(validToken), func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") })
	h.post(t, bearer(validToken), func(r *http.Request) { r.Method = http.MethodPut })
	// Other routes are not counted, but use the address limit.
	other, err := http.Get(h.server.URL + "/other")
	if err != nil {
		t.Fatal(err)
	}
	_ = other.Body.Close()
	h.post(t, bearer(validToken), nil)

	var collected metricdata.ResourceMetrics
	if err := h.reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			switch data := m.Data.(type) {
			case metricdata.Sum[int64]:
				for _, p := range data.DataPoints {
					got[m.Name+" "+p.Attributes.Encoded(attribute.DefaultEncoder())] = p.Value
				}
			case metricdata.Histogram[float64]:
				for _, p := range data.DataPoints {
					got[m.Name+" "+p.Attributes.Encoded(attribute.DefaultEncoder())] = int64(p.Count)
				}
			default:
				t.Fatalf("%s has unexpected data %T", m.Name, m.Data)
			}
		}
	}
	want := map[string]int64{}
	for result, cause := range map[string]string{
		"ok": "", "UNAUTHENTICATED": "malformed_token", "UNSUPPORTED_MEDIA_TYPE": "content_type",
		"METHOD_NOT_ALLOWED": "method", "RATE_LIMITED": "address_limit",
	} {
		want["continuity_ingest_requests_total cause="+cause+",result="+result] = 1
		want["continuity_ingest_request_duration_seconds result="+result] = 1
	}
	if !maps.Equal(got, want) {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}
