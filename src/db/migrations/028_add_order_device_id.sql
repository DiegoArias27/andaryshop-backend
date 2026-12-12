-- Replaces ip_address as the key createOrder's ghost-order check (and
-- getMyUncontactedOrder's reminder banner) actually matches on — several
-- customers sharing one WiFi/IP were getting lumped together as "the same
-- person" under ip_address alone. device_id is a random id the frontend
-- generates once and keeps in localStorage (see getDeviceId), so it follows
-- the browser, not the network, while still persisting across visits.
-- ip_address itself stays — still captured, just no longer what the ghost
-- check matches on.
ALTER TABLE orders ADD COLUMN device_id VARCHAR(64) NULL AFTER ip_address;
