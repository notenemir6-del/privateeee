# Memecoin Alerts
Chains: Solana, Ethereum, BNB, Base. Tabs: Trending, Movers, Gainers, New, Tracker, Alerts.

    node server.js          # live data (Node 18+, no npm install)
    MOCK=1 node server.js   # fake data to try the UI
Open http://localhost:3000

- Movers: pool older than N days (default 90) with volume above $X (default 5k, 1h window).
- Gainers: older coin where 4+ different wallets each bought $100+ in the last 60 min.
- Trending / New: GeckoTerminal trending and newest pools.
- Tracker: add wallets; shows buys/sells + tokens bought by 2+ of your wallets.
  - EVM wallets need a free Etherscan API key (Settings). Solana works on the public RPC but a free Helius URL is far more reliable.
- Alerts: web (sound + desktop notification) and Telegram (Settings). Plus custom rules.
- Data: GeckoTerminal free API (~30 calls/min), so a full scan cycle takes about a minute.
- Binds to 127.0.0.1, no login. Not financial advice.
