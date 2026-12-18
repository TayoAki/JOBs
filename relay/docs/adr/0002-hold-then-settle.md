# Credit is held before a request and settled after

A generation starts by reserving its worst-case cost in one atomic statement (`update balances set held = held + h where balance - held >= h`). If that fails, the request gets 402 before any provider is called. When it ends, one transaction releases the hold, charges the provider-reported cost, writes a usage ledger entry (unique per generation, so settling twice is a no-op) and adds to the key's spend. Checking the balance and debiting afterwards, as the video does, lets parallel requests overspend and loses charges when the debit fails.

The hold covers estimated prompt tokens plus `max_tokens`, or `DEFAULT_MAX_TOKENS` when the request sets none, for the priciest endpoint in the plan, so fallbacks never need a second hold. Without `max_tokens` the real cost can exceed the hold. The balance may then go slightly negative, which blocks further requests until a top-up. We chose that over holding for a model's full output limit, which would lock out small balances.

Billing rules: no charge when a response produced no output and didn't finish normally. A stream cut off by the client or a provider failure is billed on estimated tokens (about 4 characters per token) when the provider never reported usage. A stale hold, left by a crash, is released without charging after `STALE_HOLD_MS`.

## Considered options

- Post-paid with periodic invoicing: simpler, but needs credit checks and collections we don't want at MVP.
