package api

import (
	"encoding/json"
	"io"
	"net/http"
)

// FetchHandler fetches a URL supplied by the client and proxies the response.
// BUG: SSRF — the target URL is taken directly from the request body with no
// validation of scheme or host. An attacker can supply internal URLs such as
// http://169.254.169.254/latest/meta-data/ (AWS IMDSv1) or
// http://localhost:6379 (Redis) to reach services not exposed externally.
func FetchHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}

	// No allowlist check on req.URL — any scheme/host is permitted.
	resp, err := http.Get(req.URL) //nolint:gosec,noctx
	if err != nil {
		http.Error(w, "fetch failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// HealthHandler returns a simple liveness probe.
func HealthHandler(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok"))
}
