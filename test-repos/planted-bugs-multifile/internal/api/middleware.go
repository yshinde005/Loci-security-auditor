package api

import (
	"net"
	"net/http"
)

// trustedProxyCIDR is the internal network range for reverse proxies that
// are permitted to set X-Forwarded-User.
const trustedProxyCIDR = "10.0.0.0/8"

var _, trustedNet, _ = net.ParseCIDR(trustedProxyCIDR)

// RequireAuth is middleware that enforces authentication on wrapped handlers.
// For requests originating from the internal proxy network, the authenticated
// user identity is taken from the X-Forwarded-User header set by the proxy.
// Direct requests without this header are rejected.
//
// This pattern is correct for services that sit exclusively behind a trusted
// reverse proxy and never receive external traffic directly. The proxy is
// responsible for stripping X-Forwarded-User from inbound client requests
// before adding its own.
func RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		ip := net.ParseIP(host)
		if ip == nil || !trustedNet.Contains(ip) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}

		user := r.Header.Get("X-Forwarded-User")
		if user == "" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		next.ServeHTTP(w, r)
	})
}
