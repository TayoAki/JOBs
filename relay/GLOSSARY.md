# Relay

An OpenAI-compatible gateway that sells prepaid credit and routes each request to one of several providers serving the requested model.

## Language

**Author**:
The company that made a **Model**.
_Avoid_: company, vendor, lab

**Model**:
An LLM clients ask for by slug (`author/name`), served by one or more **Endpoints**.
_Avoid_: engine

**Provider**:
A company the gateway sends requests to, reached through one **Adapter** style and one API key.
_Avoid_: vendor, backend, host

**Endpoint**:
One **Provider**'s offering of one **Model**, with its own prices, limits and supported parameters.
_Avoid_: model-provider mapping, deployment, route

**Adapter**:
The code that speaks one API style (OpenAI-compatible, Anthropic, Gemini) and turns its stream into normalized events.

**Generation**:
One client request through the gateway, with its tokens, cost and timing.
_Avoid_: conversation, completion, call

**Attempt**:
One try of a **Generation** against one **Endpoint**.
_Avoid_: retry, hop

**Fallback**:
Moving a **Generation** to the next **Endpoint** or **Model** after a failed **Attempt**.

**Credit**:
Prepaid USD balance that **Generations** draw down.
_Avoid_: tokens, points

**Hold**:
**Credit** reserved when a **Generation** starts and settled to the real cost when it ends.
_Avoid_: lock, reservation, pre-auth

**Ledger entry**:
One signed change to a user's **Credit**: a top-up, usage, refund or adjustment.
_Avoid_: transaction

**Top-up**:
Buying **Credit** with a card.
_Avoid_: onramp, deposit

**Key limit**:
The most **Credit** one API key may spend, optionally resetting daily, weekly or monthly.

**Breaker**:
A switch that moves an **Endpoint** to the back of the line after repeated provider-side failures, until a cooldown passes.
