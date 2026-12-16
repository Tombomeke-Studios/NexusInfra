-- A node's own agent token, sealed with SECRETS_KEY (#582). Null: the node
-- keeps the shared INTERNAL_API_TOKEN, as every node before this.
ALTER TABLE "Node" ADD COLUMN "agentTokenSealed" TEXT;
