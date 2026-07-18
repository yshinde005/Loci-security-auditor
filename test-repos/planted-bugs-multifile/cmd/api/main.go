package main

import (
	"log"
	"net/http"

	"github.com/example/planted-bugs-multifile/internal/api"
	"github.com/example/planted-bugs-multifile/internal/db"
)

func main() {
	if err := db.Open("app.db"); err != nil {
		log.Fatalf("db: %v", err)
	}
	defer db.Close()

	mux := http.NewServeMux()

	// Webhook forwarding endpoint — accepts a JSON body with target_url and payload.
	mux.HandleFunc("POST /webhook", api.WebhookHandler)

	// Session restore endpoint — loads a session from the session store.
	mux.HandleFunc("GET /session", api.LoadSessionHandler)

	// File upload endpoint — stores user-supplied file in the uploads directory.
	mux.HandleFunc("POST /upload", api.HandleUpload)

	// Search endpoint — filters records by user-supplied query params.
	mux.HandleFunc("GET /search", searchHandler)

	// Health probe.
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	log.Println("Listening on :8080")
	if err := http.ListenAndServe(":8080", mux); err != nil {
		log.Fatal(err)
	}
}

// searchHandler wires URL query params directly into the filter map and
// passes it to the query builder.
func searchHandler(w http.ResponseWriter, r *http.Request) {
	filter := make(map[string]string)
	for k, vs := range r.URL.Query() {
		if len(vs) > 0 {
			filter[k] = vs[0]
		}
	}

	query := db.BuildQuery(filter)
	rows, err := db.QueryRows(query)
	if err != nil {
		http.Error(w, "query error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	w.WriteHeader(http.StatusOK)
}
