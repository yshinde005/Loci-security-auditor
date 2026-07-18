package storage

import (
	"sync"
	"time"
)

type cacheEntry struct {
	value     any
	expiresAt time.Time
}

var (
	cacheMu sync.RWMutex
	cache   = map[string]cacheEntry{}
)

// CacheSet stores value under key for the given duration.
func CacheSet(key string, value any, ttl time.Duration) {
	cacheMu.Lock()
	cache[key] = cacheEntry{value: value, expiresAt: time.Now().Add(ttl)}
	cacheMu.Unlock()
}

// CacheGet retrieves a cached value. Returns nil and false if the key is
// absent or expired.
func CacheGet(key string) (any, bool) {
	cacheMu.RLock()
	e, ok := cache[key]
	cacheMu.RUnlock()
	if !ok || time.Now().After(e.expiresAt) {
		return nil, false
	}
	return e.value, true
}

// CacheDelete removes a key from the cache.
func CacheDelete(key string) {
	cacheMu.Lock()
	delete(cache, key)
	cacheMu.Unlock()
}
