-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY "radar_sync_diagnostics_sourceId_canonicalUrl_idx"
 ON radar_sync_diagnostics ("sourceId", "canonicalUrl");
