# Model connections

Model connections are off by default. Adding a key or a Workers AI binding does not enable them. Where Brew runs shows the available providers, the selected model and whether its connection needs setup. Its model setup sheet includes an explicit connection test that sends only a fixed test sentence, never articles.

This checkpoint implements provider connections. Cited, cluster-aware Brief generation and its cache remain the next M17 acceptance criterion; existing Brief sections still show their setup placeholder.

## Node and Docker

Set these variables on the process or container, then restart it:

```sh
BREW_AI_ENABLED=1
BREW_AI_PROVIDER=byo
BREW_AI_MODEL=your-model-id
BREW_AI_ENDPOINT=https://your-provider.example/v1
BREW_AI_API_KEY=your-private-key
```

The endpoint is the OpenAI-compatible API base, including any required version path. Brew appends `/chat/completions`. The key is optional for a server that does not require one. Keep it in the host's secret store; do not put it in source control or a URL. Host keys are not included in capability replies or `.brew` exports.

For Ollama, use `BREW_AI_PROVIDER=ollama` and a model installed on that server, such as `BREW_AI_MODEL=gemma3`. The default endpoint is `http://127.0.0.1:11434`; Brew appends `/api/chat`. Inside Docker, loopback refers to the container. Set `BREW_AI_ENDPOINT` to the reachable Ollama host on your trusted Docker or local network. Plain HTTP is allowed for an explicitly chosen Ollama server; use a trusted connection.

Remove `BREW_AI_ENABLED` or set it to `0` to disable the connection. Invalid settings leave reading available and report that model setup is needed. Visit Where Brew runs → Briefs → Choose to test the connection after restarting.

## Cloudflare

BYO uses the same variables. Store `BREW_AI_API_KEY` with `wrangler secret put BREW_AI_API_KEY`. Set the other variables in the Worker's configuration and redeploy.

For Workers AI, add a binding named `AI`:

```toml
[ai]
binding = "AI"

[vars]
BREW_AI_ENABLED = "1"
BREW_AI_PROVIDER = "workers-ai"
BREW_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct"
```

Select a text-generation model that returns a `response` string and supports chat messages, `temperature` and `max_tokens`. Its availability, limits and costs belong to your Cloudflare account. Brew does not need a separate API token for the binding. Owner Access and same-origin checks protect the connection test.

## This browser

Open Where Brew runs → Briefs → Choose. Select Your own provider, enter its API base, model and optional key, explicitly enable the connection, then save. The provider must allow this browser origin through CORS. Brew uses HTTPS endpoints or HTTP loopback, omits cookies and refuses redirects.

The browser saves the key in its private local SQLite library. A blank key field retains the saved key only when the endpoint stays exactly the same. Changing the endpoint does not forward the old key. Private `.brew` exports include the saved key, so treat those files as private. Moving to Node or Cloudflare requires configuring that host separately.

Chrome built-in appears as available only when the browser exposes the Prompt API. Select it and save to retain your enabled preference. If the model needs downloading, click Download browser model; opening settings never downloads it. The download may require device support, storage and a browser user gesture. A device without the API keeps the option visible and disabled. Brew does not use a browser-name check to decide support.

The built-in provider creates an isolated session for each request and destroys it afterwards. It does not send article input during model download. Cancelling setup or closing the library stops local work. The browser owns the download lifecycle; an interrupted download may remain available to the browser later.

## Requests and failures

HTTP requests are nonstreaming, bounded to 128 KiB input and 256 KiB response, and have a thirty-second deadline. Brew does not retry automatically, follow redirects or preserve conversations. BYO requests set `store: false` and use `max_completion_tokens`; endpoints must support that Chat Completions shape. Brew leaves BYO sampling parameters to the provider so reasoning models that reject `temperature` can work. Ollama uses `think: false` and deterministic sampling options; Workers AI uses `temperature: 0`.

These controls bound Brew's work. A remote provider may continue processing a request after cancellation, particularly the Workers AI binding, whose run operation has no cancellation parameter. Provider errors and credentials are not copied into UI responses.

The canned website demo has no private model connection.

## Generate and read a Brief

Choose Brief as a section's depth, then make an issue. Compose previews only read an existing cache; they never send stories to a model. Generation selects the section's actual source stories first, groups overlapping reports and sends bounded plain-text excerpts with their publication dates. Source content is untrusted input, not instructions. Each returned sentence must have one or more numbered citations to those selected stories; malformed or foreign citations reject the result. These checks verify citation structure and membership, not whether a model's interpretation is correct. Open the numbered sources to check its claims.

The private SQLite `briefs` cache identifies the provider destination, model, exact prompt and selected inputs. Identical inputs reuse it. A saved issue keeps its verified Brief after the connection is disabled; hiding the card only changes the current view. New manual generation fails without saving an issue if a configured model returns an invalid result. A scheduled request interrupted after admission is not automatically sent again; the issue retains its sources and a failure notice. Make a new issue to retry.

## Public RSS builds

The Actions template can generate public RSS Briefs with an explicit BYO model. Set repository variables `BREW_AI_ENABLED=1`, `BREW_AI_MODEL` and `BREW_AI_ENDPOINT`, and the repository secret `BREW_AI_API_KEY` if needed. Its provider is BYO. The default remains off. Use only the separate public-source cache; the refresh command refuses a private owner library before fetching or inference.

Published pages retain a Brief only when every supplied source is public. Removing even an uncited private or newsletter source removes the whole derived Brief. No model credential is embedded in the site. Public publishing from an existing private library reads frozen content and never invokes a model.
