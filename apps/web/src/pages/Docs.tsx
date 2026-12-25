export function Docs() {
  return (
    <div className="prose">
      <h1>How Foretell works</h1>
      <p>
        Foretell is a <b>simulation</b> of a prediction market. You trade shares in YES or NO answers to questions that a public data source settles. Everything is priced in points,
        and points have <b>no cash value</b>: you get 1,000 when you start, and there is no way to buy, sell, withdraw or transfer them.
      </p>

      <h2>Quick start</h2>
      <ol>
        <li><a href="#/signup">Create an account</a> (or start a demo account from the log-in page). You get 1,000 points.</li>
        <li>Open a market. The price of a YES share is the market's estimate of the chance the answer is YES.</li>
        <li>Buy YES if you think the chance is higher than the price, NO if lower. Log a forecast to be scored.</li>
        <li>After the contract closes and its source is read, each share of the right answer pays 1 point.</li>
      </ol>

      <h2>Contracts</h2>
      <p>
        Every contract names one public source and a rule the computer can check, for example: <i>"the USGS catalogue lists at least 1 earthquake of magnitude 5.0 or higher inside this
        latitude and longitude box between these two UTC times"</i>. There is no free text in a rule. The rule and source are frozen at the first trade; after that the curator can't
        change them (the database refuses too).
      </p>
      <p>Questions about elections, politics or anything contentious are not accepted, and neither is betting language.</p>

      <h2>Agora: every domain in one directory</h2>
      <p>
        <a href="#/agora">Agora</a> lists markets from every domain: earthquakes, weather and river levels. Filter by domain, search, and sort by closing time or points traded. Each row
        carries a badge for its data source and whether it reads a live feed or an offline fixture. Weather and river-level markets use deterministic synthetic series, so they are
        demonstrations of the mechanism, not forecasts of real conditions. Trading is the same in every domain.
      </p>

      <h2>Trading</h2>
      <ul>
        <li>One YES plus one NO is a <b>complete set</b>, backed by exactly 1 point held in the contract's escrow. You can mint a set for 1 point or merge one back.</li>
        <li>YES and NO each trade on their own order book, run by the Counterpoint exchange engine (price-time priority, partial fills, no self-trades).</li>
        <li>A market-making bot (Spreadcraft) quotes both books around one fair value, so YES ask + NO ask is always more than 1 point and there is no free lunch against minting.</li>
        <li>Trading stops at the close time, even if the timer has not yet run.</li>
      </ul>

      <h2>Resolution</h2>
      <ol>
        <li>After close, the contract waits a <b>finality window</b> so the source can publish corrections (earthquake magnitudes are often revised).</li>
        <li>The resolver reads the named source once, stores the exact payload, its SHA-256 hash, the URL and the time, and computes the rule's number from it.</li>
        <li>If the source is down, slow, rate-limiting, or sends something malformed, nothing is decided. It retries; if the source still has not answered by the deadline, the contract is
          <b> void</b> and every share refunds 0.5 point (each complete set's 1 point).</li>
        <li>Anyone can re-check a resolution: the page recomputes the outcome from the stored payload.</li>
      </ol>

      <h2>Disputes and settlement</h2>
      <p>
        For a fixed window after resolution anyone with an account can open a dispute. While a dispute is open nothing is paid. A reviewer either upholds the resolution or voids the
        contract. When the window has passed, settlement runs once: winning shares pay 1 point, losing shares are retired, and the payout always equals the escrow exactly.
      </p>

      <h2>Scoring</h2>
      <p>
        Forecasts are stamped with the server's time and chained by hash, so they can't be backdated or edited without the chain breaking. The scoreboard uses each forecaster's last
        forecast before close and reports the Brier score and a calibration chart.
      </p>

      <h2>Authentication</h2>
      <p>
        There are two kinds of account. An <b>email account</b> signs in with a password (optionally with two-factor: authenticator, emailed code or recovery codes), keeps an HttpOnly session cookie, and can create API keys once its email is
        verified. A <b>demo account</b> has no email: it is an API key kept in this browser. Both trade the same simulated points. Sign-in with Google or GitHub appears only when the server is configured for it. Account data (email, password,
        sessions, plans) is stored apart from the market log, so it never affects replay or settlement.
      </p>

      <h2>Configuration</h2>
      <pre>{`DATABASE_URL        Postgres connection (required)
ADMIN_TOKEN         curator token for contract and dispute routes
APP_URL             public origin, used in emailed links and OAuth redirects
AUTH_PER_MIN        auth requests per IP per minute (default 30; in process memory)
GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET   optional OAuth
COOKIE_SECURE=1     mark the session cookie Secure (also automatic behind https)
MAIL_DEV_OUTBOX=1   keep mail in dev_emails and serve /v1/dev/outbox (otherwise only NODE_ENV=development|test)`}</pre>
      <p>No mail provider is configured: messages are logged and, in development or test, readable at <code>GET /v1/dev/outbox?to=</code>. Billing is simulated: no card is charged and plans only change usage limits.</p>

      <h2>API</h2>
      <pre>{`POST /v1/accounts                {name}             -> {apiKey}  (demo, 1,000 points)
POST /v1/auth/signup|login|logout, /v1/auth/verify-email|forgot|reset   email accounts
GET  /v1/account  ·  /v1/dashboard  ·  /v1/billing  (session cookie)
POST /v1/account/api-keys        {label}            -> {apiKey}  (verified email)
GET  /v1/contracts                                  list with probability, spread, volume
GET  /v1/contracts/:id                              terms, rule, books, history, disputes
POST /v1/contracts/:id/trade      {outcome, side, type, price, quantity, clientOrderId}
POST /v1/contracts/:id/mint|merge {pairs}
POST /v1/contracts/:id/forecasts  {probability}
GET  /v1/contracts/:id/resolution                   evidence, attempts, re-verification
POST /v1/contracts/:id/disputes   {reason}
GET  /v1/scoreboard  ·  GET /v1/forecasts/verify  ·  GET /v1/events?after=
Authorization: Bearer <apiKey>`}</pre>

      <h2>Deployment</h2>
      <p>One Node process serves the API, the landing page at <code>/</code> and this app at <code>/app</code>, against one Postgres database (single writer). Build with <code>npm run build</code>, run <code>node apps/server/dist/main.js</code> with <code>DATABASE_URL</code> set. Foretell builds against the Counterpoint engine through a relative path.</p>

      <h2>Testing</h2>
      <p>Server tests need a throwaway Postgres: <code>TEST_DATABASE_URL=… npm run test:server</code> (the database is wiped). See <code>docs/USER_FLOW.md</code> in the repository for what the account tests cover.</p>

      <h2>Known limits</h2>
      <ul>
        <li>Simulated points only. Not a betting product, not financial advice.</li>
        <li>Two contract types (count and largest magnitude) over earthquake catalogues; one live source (USGS) and one offline synthetic catalogue.</li>
        <li>Disputes are decided by a single curator; there is no appeal.</li>
        <li>Email is never sent: no provider is configured, so messages go to the development outbox. Billing, cards and invoices are simulated.</li>
        <li>Auth rate limits and sign-in lockouts are kept in process memory, so they protect one server instance only.</li>
        <li>One server process (single writer). Recovery replays the full log; there are no snapshots yet.</li>
      </ul>
    </div>
  );
}
