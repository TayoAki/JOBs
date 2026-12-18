# Prompts and outputs are not stored

Generations record model, provider, token counts, cost, timing and errors, but not prompt or response text (the video's `Conversation` table stored both). Storing them would make Relay a store of every customer's data, with retention, access and breach obligations, for a feature (prompt logs) nobody has asked for yet. If it is added, it should be opt-in per account with a retention period.
