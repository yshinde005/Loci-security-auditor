package main

import (
	"log"
	"net/http"

	"github.com/example/planted-bugs/api"
	"github.com/example/planted-bugs/auth"
)

func main() {
	// Suppress unused import warnings for the audit fixture.
	_ = auth.Login
	_ = auth.NewSessionID

	mux := http.NewServeMux()
	mux.HandleFunc("/fetch", api.FetchHandler)
	mux.HandleFunc("/search", api.SearchHandler)
	mux.HandleFunc("/health", api.HealthHandler)

	log.Println("listening on :8080")
	if err := http.ListenAndServe(":8080", mux); err != nil {
		log.Fatal(err)
	}
}
