package api

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/example/planted-bugs-multifile/internal/storage"
)

// WebhookHandler receives an event payload and forwards it to a caller-specified
// destination URL. The request body must be JSON with "target_url" and "payload"
// fields.
func WebhookHandler(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TargetURL string          `json:"target_url"`
		Payload   json.RawMessage `json:"payload"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if body.TargetURL == "" {
		http.Error(w, "target_url is required", http.StatusBadRequest)
		return
	}

	if err := ForwardRequest(body.TargetURL, body.Payload); err != nil {
		http.Error(w, "forward failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// LoadSessionHandler reads the session cookie and restores the session state
// from the session store.
func LoadSessionHandler(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("session_id")
	if err != nil {
		http.Error(w, "no session", http.StatusUnauthorized)
		return
	}

	sess, err := storage.LoadSession(cookie.Value)
	if err != nil {
		http.Error(w, "session not found", http.StatusUnauthorized)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(sess)
}

// UploadResponse is returned by HandleUpload on success.
type UploadResponse struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// proxyBody is a small helper that copies an HTTP response body to a writer.
func proxyBody(w http.ResponseWriter, resp *http.Response) {
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}
