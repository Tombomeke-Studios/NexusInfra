-- The CA whose certificates this node's agent serves (#608), a public
-- certificate in PEM. Null: the orchestrator trusts the public CAs, as before.
ALTER TABLE "Node" ADD COLUMN "agentCa" TEXT;
