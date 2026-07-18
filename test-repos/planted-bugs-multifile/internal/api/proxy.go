package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
)

// ForwardRequest sends the payload to the target URL as a JSON POST and
// discards the response body. It validates that the URL is syntactically
// well-formed before making the request.
func ForwardRequest(target string, payload json.RawMessage) error {
	if _, err := url.Parse(target); err != nil {
		return fmt.Errorf("invalid target URL: %w", err)
	}

	resp, err := http.Post(target, "application/json", bytes.NewReader(payload)) //nolint:gosec,noctx
	if err != nil {
		return fmt.Errorf("forward: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		return fmt.Errorf("target returned %d", resp.StatusCode)
	}
	return nil
}
