# certs

Mounted read-only into the orchestrator as `/certs` (#581). Put a CA certificate
(PEM) here that the orchestrator should trust beside Node's public CAs — for
example NexusFleet's own CA, when node agents sit behind a TLS proxy and their
agent URLs start with `https://`. Then set, in `.env`:

    NODE_EXTRA_CA_CERTS=/certs/nexusfleet-ca.pem

and recreate the orchestrator (`docker compose up -d orchestrator`). Node reads
the file once, at start. Only the certificate goes here, never its private key:
whoever holds the key can sign a certificate for any name the orchestrator
calls. A different folder: `EXTRA_CA_CERTS_DIR` in `.env`.
