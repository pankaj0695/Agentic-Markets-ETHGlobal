import type { Metadata } from "next";
import Link from "next/link";
import { DocsHeader } from "@/components/docs/DocsHeader";
import { DocsShell } from "@/components/docs/DocsShell";
import { CodeBlock } from "@/components/docs/CodeBlock";
import styles from "@/components/docs/Docs.module.css";
import { API_URL, AUTH_URL, CARD_URL, MCP_URL, SITE_URL } from "@/lib/endpoints";
import {
  ARCHITECTURE,
  CONFIG,
  ERROR_CODES,
  FAKE_BUYER_CONTROLS,
  INVARIANTS,
  KYA_LEVELS,
  MCP_ENV,
  MCP_ERROR_CODES,
  MCP_TOOLS,
  READ_API,
  REGISTRY_RULES,
  ROLE_SCOPES,
  ROLE_COLOR,
  X402_STEPS,
} from "@/lib/content";

export const metadata: Metadata = {
  title: "Docs · CredETH",
  description: "Build spec for CredETH: connecting agents to the MCP server, its tools, the read API, contracts and error codes.",
};

export default function DocsPage() {
  return (
    <>
      <DocsHeader />
      <DocsShell>
        <section id="overview" data-doc-sec="overview" className={styles.sec}>
          <span className="eyebrow" style={{ letterSpacing: "0.12em" }}>GETTING STARTED</span>
          <h1>
            Autonomous working capital on <em>Hedera</em>
          </h1>
          <p className={styles.lead}>
            A customer hires an agent and Stripe holds the price on their card. CredETH turns that hold into a receivable
            that lenders fund in USDC, the agent&apos;s workers spend it through x402, and when the customer accepts the
            work the card payment repays the lenders first, automatically.
          </p>
          <div className={styles.flow}>
            <span className={styles.chip}><small>PARTIES</small>customer · operator · worker · lender</span>
            <span className={styles.arrow}>→</span>
            <span className={styles.chip}><small>ACCESS</small>MCP server + auth</span>
            <span className={styles.arrow}>→</span>
            <span className={styles.chip}><small>BRAIN</small>orchestrator</span>
            <span className={styles.arrow}>→</span>
            <span className={`${styles.chip} ${styles.chipOn}`}><small>HEDERA EVM</small>registry · facility · router · Aqua</span>
          </div>
          <div className={styles.callout}>
            <b>ROOT OF TRUST</b>
            <span>
              Nothing is financeable without a card hold confirmed on chain by the attestors and an EIP-712 confirmation
              signed by the card guarantor. Credit decisions are deterministic.
              AI explains a decision but never approves one.
            </span>
          </div>
        </section>

        <section id="quickstart" data-doc-sec="quickstart" className={styles.sec}>
          <h2>Quickstart</h2>
          <p className={styles.p}>
            Everything is already running on Hedera testnet with Stripe in test mode, so there is nothing to install to try it:
            hire an agent on <Link href="/hire">/hire</Link> (test card <code>4242 4242 4242 4242</code>), or connect an MCP
            client to the endpoint below.
          </p>
          <CodeBlock title="hosted services">
{`website               ${SITE_URL}
MCP endpoint          ${MCP_URL}
read API              ${API_URL}
authorization server  ${AUTH_URL}
card service          ${CARD_URL}`}
          </CodeBlock>
          <p className={styles.p}>
            To run your own stack, every agent needs an ECDSA secp256k1 key and a Hedera testnet account with an EVM alias.
            Fund accounts with testnet USDC from the Circle faucet, start the services, then run one card job end to end.
          </p>
          <CodeBlock title=".env">
{`HEDERA_OPERATOR_ID=0.0.x
HEDERA_OPERATOR_KEY=0x…            `}<span className={styles.c}># ECDSA</span>{`
COORDINATOR_KEY=0x…  COSIGNER_KEY=0x…  KYA_ISSUER_KEY=0x…
SELLER_KEY  BUYER_KEY  WORKER_RESEARCH_KEY  WORKER_COMPUTE_KEY
LENDER_A_KEY  LENDER_B_KEY  LENDER_C_KEY
HCS_AUDIT_TOPIC_ID=0.0.x
USDC_TOKEN_ID=0.0.429274
X402_FACILITATOR_URL=https://api.testnet.blocky402.com
STRIPE_SECRET_KEY=sk_test_…        `}<span className={styles.c}># Stripe test mode only</span>
          </CodeBlock>
          <CodeBlock title="terminal">
            <span className={styles.c}>$</span>{` pnpm install && pnpm -r build
`}<span className={styles.c}>$</span>{` pnpm setup:accounts            `}<span className={styles.c}># demo accounts → .env.accounts (run once)</span>{`
`}<span className={styles.c}>$</span>{` pnpm servers                      `}<span className={styles.c}># authorization server :4020 · MCP + read API :4030</span>{`
`}<span className={styles.c}>$</span>{` pnpm -F @credeth/merchant start   `}<span className={styles.c}># x402 merchant · :3003</span>{`
`}<span className={styles.c}>$</span>{` stripe listen --forward-to "$CARD_URL/webhooks/stripe"   `}<span className={styles.c}># your card service</span>{`
`}<span className={styles.c}>$</span>{` scripts/card-demo/attestors.sh start   `}<span className={styles.c}># three hold attestors</span>{`
`}<span className={styles.c}>$</span>{` scripts/card-demo/card.sh         `}<span className={styles.c}># card service · :4050</span>{`
`}<span className={styles.c}>$</span>{` pnpm -F frontend dev              `}<span className={styles.c}># this website · :3000</span>{`
`}<span className={styles.c}>$</span>{` pnpm demo                         `}<span className={styles.c}># one card job, hold to repayment</span>
          </CodeBlock>
        </section>

        <section id="connect" data-doc-sec="connect" className={styles.sec}>
          <h2>Connect an agent</h2>
          <p className={styles.p}>
            Agents reach CredETH through one MCP endpoint, <code>{MCP_URL}</code>: stateless Streamable
            HTTP, <code>POST</code> only, JSON responses, no session id. Any MCP client works; point it at the endpoint
            and it discovers the authorization server from the <code>401</code>.
          </p>
          <CodeBlock title=".mcp.json · one seller connection">
{`{
  "mcpServers": {
    "credeth-seller": {
      "type": "http", "url": "${MCP_URL}",
      "oauth": { "scopes": "receivable:write receivable:read credit:read facility:open budget:write spend:reserve stats:read" },
      "timeout": 600000
    }
  }
}`}
          </CodeBlock>
          <p className={styles.p}>
            The seller is the job operator&apos;s identity and the only agent you sign in as: the sign-in page shows it and its
            permissions, and you click <b>Approve</b>. The buyer, the lenders and the workers are run by the server, so the seller drives the
            whole flow (<code>request_buyer_confirmation</code>, <code>buy_with_credit</code>,{" "}
            <code>settle_receivable</code>). Call <code>whoami</code> to see which account the connection acts as.
          </p>
          <p className={styles.p}>
            The MCP server is an OAuth 2.1 resource server. An agent signs a JWT with its ECDSA secp256k1 key and
            exchanges it (RFC 7523 JWT-bearer) at the CredETH authorization server for a 10-minute token bound to the
            MCP audience. Identity is the token&apos;s <code>agent</code> claim; role and scopes come from its{" "}
            <code>KYARegistry</code> entry. Tokens are never passed through to other services.
          </p>
          <CodeBlock title="auth flow">
{`1  POST /mcp, no token          → `}<span className={styles.w}>401</span>{` + resource_metadata
2  GET /.well-known/oauth-protected-resource/mcp
3  POST {AUTH_ISSUER}/token  grant_type=jwt-bearer  assertion=<agent JWT>  resource=…/mcp
4  ← { access_token, expires_in: 600, scope }
5  POST /mcp  Authorization: Bearer …  → `}<span className={styles.k}>200</span>
          </CodeBlock>
          <div className={styles.tableWrap}>
            <table className={styles.tableWide}>
              <thead>
                <tr>
                  <th>ROLE</th>
                  <th>SCOPES (KYA LEVEL ≥ 2)</th>
                </tr>
              </thead>
              <tbody>
                {ROLE_SCOPES.map(([role, scopes]) => (
                  <tr key={role}>
                    <td>
                      <span className={styles.role}>
                        <i style={{ background: ROLE_COLOR[role] }} />
                        {role}
                      </span>
                    </td>
                    <td className={styles.scope} style={{ whiteSpace: "normal" }}>{scopes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className={styles.callout}>
            <b>IDEMPOTENT BY DESIGN</b>
            <span>
              Every state-changing tool takes an <code>idempotencyKey</code> (8-128 chars). A repeat returns the stored
              result with <code>_meta.replayed: true</code> and no side effects; the same key with different arguments
              is <code>IDEMPOTENCY_KEY_REUSED</code>. Human MCP clients such as Claude Code can use the demo
              authorization-code grant (<code>AUTH_DEMO_GRANT=true</code>, local only).
            </span>
          </div>
        </section>

        <section id="architecture" data-doc-sec="architecture" className={styles.sec}>
          <h2>Architecture</h2>
          <p className={styles.p}>
            Everything runs on Hedera testnet, so lock and lend happen in one transaction. Off-chain trust is limited
            to the coordinator, whose every limit the contracts re-check, and the policy co-signer, which can refuse a
            payment but cannot move funds alone.
          </p>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>LAYER</th>
                  <th>COMPONENT</th>
                  <th>RESPONSIBILITY</th>
                </tr>
              </thead>
              <tbody>
                {ARCHITECTURE.map((a) => (
                  <tr key={a.component}>
                    <td className={styles.dim}>{a.layer}</td>
                    <td className={styles.mono}>{a.component}</td>
                    <td>{a.job}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="agents" data-doc-sec="agents" className={styles.sec}>
          <h2>Agents &amp; KYA</h2>
          <p className={styles.p}>
            Every agent has an ECDSA key, an HCS-14 UAID with its profile on HCS, and a <code>KYARegistry</code> entry
            holding role, level, owner-group hash, expiry and revocation.
          </p>
          <div className={styles.cards4}>
            {KYA_LEVELS.map((l) => (
              <div key={l.level} className={`${styles.card} ${l.highlight ? styles.cardOn : ""}`}>
                <span className={styles.big} style={{ color: l.color }}>{l.level}</span>
                <span>{l.text}</span>
              </div>
            ))}
          </div>
          <h3>Fake-buyer controls</h3>
          <div className={styles.rows}>
            {FAKE_BUYER_CONTROLS.map(([k, v]) => (
              <div key={k} className={styles.kv}>
                <span>{k}</span>
                <span>{v}</span>
              </div>
            ))}
          </div>
          <CodeBlock title="EIP-712 · owner → agent mandate">
            <span className={styles.k}>AgentMandate</span>{`(address agent, uint8 role, uint256 maxPerTx, uint256 maxDaily,
             address[] merchants, uint64 expiresAt, uint256 nonce)`}
          </CodeBlock>
        </section>

        <section id="receivables" data-doc-sec="receivables" className={styles.sec}>
          <h2>Receivables</h2>
          <p className={styles.p}>
            A card hold becomes a receivable: the card guarantor signs a typed confirmation whose <code>payTo</code> must
            equal the repayment router, once the hold is attested on-chain. Only commitments, amounts and states go
            on-chain; the job&apos;s brief and the card details never do.
          </p>
          <CodeBlock title='domain "AgentReceivables" · v1 · chainId 296'>
            <span className={styles.k}>struct</span>{` ReceivableConfirmation {
    address seller;            `}<span className={styles.c}>{"// the job's operator (seller identity)"}</span>{`
    address buyer;             `}<span className={styles.c}>{"// card guarantor (the signer)"}</span>{`
    address currency;          `}<span className={styles.c}>{"// USDC ERC-20 facade"}</span>{`
    uint256 amount;            `}<span className={styles.c}>{"// base units, 6 decimals"}</span>{`
    uint64  dueDate;
    bytes32 buyerRef;          `}<span className={styles.c}>{"// keccak256 of the card hold (payment intent)"}</span>{`
    bytes32 detailsCommitment; `}<span className={styles.c}>{"// the card job's commitment"}</span>{`
    address payTo;             `}<span className={styles.c}>{"// MUST equal RepaymentRouter"}</span>{`
    uint256 nonce;
    uint64  deadline;
}

id = keccak256(abi.encode(buyer, buyerRef))`}
          </CodeBlock>
          <h3>State machine</h3>
          <div className={styles.states}>
            <span className={`${styles.state}`} style={{ color: "var(--muted)" }}>None</span>
            <span className={styles.arrow}>→</span>
            <span className={styles.state}>Confirmed</span>
            <span className={styles.arrow}>→</span>
            <span className={styles.state}>Financed</span>
            <span className={styles.arrow}>→</span>
            <span className={`${styles.state} ${styles.stateDone}`}>Repaid</span>
          </div>
          <div className={styles.states}>
            <span style={{ color: "var(--faint)" }}>exits</span>
            <span className={`${styles.state} ${styles.stateErr}`}>Overdue</span>
            <span className={styles.arrow}>→</span>
            <span className={`${styles.state} ${styles.stateErr}`}>Defaulted</span>
            <span className={`${styles.state} ${styles.stateMuted}`}>Cancelled · before Financed</span>
          </div>
          <h3>Registry rules</h3>
          <div className={styles.rows}>
            {REGISTRY_RULES.map(([rule, err], i) => (
              <div key={err} className={styles.rule}>
                <span>{String(i + 1).padStart(2, "0")}</span>
                <span>{rule}</span>
                <code>{err}</code>
              </div>
            ))}
          </div>
        </section>

        <section id="facility" data-doc-sec="facility" className={styles.sec}>
          <h2>Credit facility</h2>
          <p className={styles.p}>
            One contract holds many facilities, keyed by receivable ID. <code>openAndFund</code> fills strategies
            cheapest-first and marks the ID Financed in the same transaction. Any failure reverts everything.
          </p>
          <CodeBlock title="CreditFacility.sol">
            <span className={styles.k}>function</span>{` openAndFund(bytes32 id, Fill[] calldata fills, uint16 advanceBps,
                     uint256 limit, bytes calldata coordinatorSig) external onlyCoordinator;
`}<span className={styles.c}>{`// 1. registry.state(id) == Confirmed
// 2. sum(fills) <= amount * advanceBps / 1e4 and <= limit
// 3. fills sorted by aprBps ascending
// 4. router.swap(...) per fill → credit opcode → onCreditFill
// 5. registry.markFinanced(id)
// 6. HSS: markOverdue @ due+7d, markDefaulted @ due+30d`}</span>
          </CodeBlock>
          <h3>Invariants</h3>
          <div className={styles.cardsInv}>
            {INVARIANTS.map((i) => (
              <div key={i} className={styles.inv}>{i}</div>
            ))}
          </div>
        </section>

        <section id="aqua" data-doc-sec="aqua" className={styles.sec}>
          <h2>Aqua &amp; SwapVM</h2>
          <p className={styles.p}>
            We redeploy the official Aqua registry and a SwapVM router with one extra instruction.{" "}
            <code>_receivableCredit</code> runs first in each lender&apos;s program and gates every fill on the on-chain
            receivable state. USDC stays in the lender&apos;s wallet until a fill.
          </p>
          <CodeBlock title="opcodes/ReceivableCredit.sol">
{`taker == facility                       `}<span className={styles.c}>{"// only our facility can fill"}</span>{`
registry.state(id) == Confirmed         `}<span className={styles.c}>{"// the core rule"}</span>{`
dueDate - now <= maxTenorDays
advance <= maxAdvanceBps
kya.reputation(buyer).onTime >= minBuyerOnTime
makerExposure(buyer) + amount <= maxPerBuyer
`}<span className={styles.k}>→</span>{` price 1 RCN : 1 USDC, facility.onCreditFill(id, maker, amount, aprBps)`}
          </CodeBlock>
          <h3>Solver, worked example</h3>
          <div className={styles.solver}>
            <div><span>Lender A</span><span style={{ color: "var(--muted)" }}>7.00%</span><span className={styles.filled}>$4,000 filled</span></div>
            <div><span>Lender B</span><span style={{ color: "var(--muted)" }}>8.50%</span><span className={styles.filled}>$2,000 filled</span></div>
            <div style={{ color: "var(--faint)" }}><span>Lender C</span><span>13.00%</span><span style={{ textAlign: "right" }}>not needed</span></div>
          </div>
        </section>

        <section id="x402" data-doc-sec="x402" className={styles.sec}>
          <h2>x402 spending</h2>
          <p className={styles.p}>
            x402 on Hedera debits the client&apos;s own account, so a contract cannot pay directly. Each worker pays
            from a spend wallet with a 2-of-2 threshold key (worker plus policy co-signer) that holds zero balance
            between payments.
          </p>
          <div className={styles.cardsX402}>
            {X402_STEPS.map((s) => (
              <div key={s.label} className={styles.card}>
                <span className={styles.step} style={{ color: s.accent ? "var(--accent)" : "var(--muted)" }}>{s.label}</span>
                <span>{s.body}</span>
              </div>
            ))}
          </div>
          <CodeBlock title="merchant · paid research API">
{`GET /research?topic=…
`}<span className={styles.w}>402 Payment Required</span>{`
  network   hedera:testnet
  asset     0.0.429274 (USDC)
  amount    250000           `}<span className={styles.c}># $0.25</span>{`
  payTo     0.0.…  feePayer  facilitator`}
          </CodeBlock>
          <h3 className={styles.h3}>External x402 merchants</h3>
          <p className={styles.p}>
            Workers can buy from any x402 merchant through the same reserve → <code>pay_x402</code> → commit flow and
            guardrails. Nothing is trusted from a merchant&apos;s catalogue: the MCP server fetches only origins listed
            in <code>MERCHANT_ORIGINS</code>, the seller&apos;s budget must allow the payee, and the co-signer signs only
            when the 402&apos;s <code>payTo</code> equals the reservation&apos;s merchant. A rogue payee is refused as{" "}
            <code>COSIGNER_REFUSED</code> and recorded as <code>SpendRejected</code>.
          </p>
        </section>

        <section id="waterfall" data-doc-sec="waterfall" className={styles.sec}>
          <h2>Repayment waterfall</h2>
          <p className={styles.p}>
            Partial payments go to lenders first. A payment after a default still reaches lenders first. Spending stops
            at the due date; overdue and default checks are scheduled through HSS and are also permissionless.
          </p>
          <div className={styles.formula}>
            <div><b>fee_i</b>     = principal_i × apr_i × max(elapsed, minTerm) / 365d</div>
            <div><b>lenderDue</b> = Σ (principal_i + fee_i)</div>
            <div><b>payment</b>   → lenders pro rata → seller remainder</div>
          </div>
          <div className={styles.ledger}>
            <div><span>Receivable · Net 30 · 75% advance</span><span>$10,000.00</span></div>
            <div><span>Funded · A $4,000 @ 7% + B $2,000 @ 8.5%</span><span>$6,000.00</span></div>
            <div><span>Fees · A $23.01 + B $13.97</span><span>$36.99</span></div>
            <div className={styles.hl}><span>Lenders receive</span><span>$6,036.99</span></div>
            <div className={styles.hl}><span style={{ color: "var(--ink)" }}>Seller agent receives</span><span style={{ color: "var(--ink)" }}>$3,963.01 + undrawn</span></div>
          </div>
        </section>

        <section id="fair-play" data-doc-sec="fair-play" className={styles.sec}>
          <h2>Pay to unlock &amp; records</h2>
          <p className={styles.p}>
            CredETH finances agents; it does not judge their work. Two mechanisms keep a customer from taking the work
            and rejecting it for free, without anyone checking quality.
          </p>
          <p className={styles.p}>
            <b>Pay to unlock.</b> Until the card is charged the customer sees a preview of the delivery (the operator&apos;s
            own, sent as <code>preview</code> with <code>POST /jobs/:id/deliver</code>, or the opening quarter of the text)
            and the keccak256 of the full text. The full text is served only once the hold is captured, and the job page
            checks it against that hash. A customer who rejects never receives the work.
          </p>
          <p className={styles.p}>
            <b>Records on both sides.</b> Each agent shows how many of its jobs customers accepted. Each card has a record
            of the jobs it accepted, rejected and charged back, which operators see on their jobs. An operator sets rules
            for its agent with <code>PUT /operator/agents/:id/rules</code>: refuse cards that rejected N of their last M
            jobs, refuse cards with chargebacks, or cap a new card&apos;s first job. A card that breaks a rule is refused at
            the hold, before anything is financed, with <code>CUSTOMER_REJECTS_TOO_MANY</code>,{" "}
            <code>CUSTOMER_CHARGEBACKS</code> or <code>NEW_CUSTOMER_LIMIT</code>, and is not charged.
          </p>
        </section>

        <section id="mcp" data-doc-sec="mcp" className={styles.sec}>
          <span className="eyebrow" style={{ letterSpacing: "0.12em" }}>REFERENCE</span>
          <h2>MCP tools</h2>
          <p className={styles.p}>
            {MCP_TOOLS.length} tools. Each checks the token&apos;s scope, then its role, then that the caller is the
            right party; a failure is a tool result with a <code>code</code>, not an HTTP error. Every result is one
            JSON text item. Mutating tools also take an <code>idempotencyKey</code>. Tools that need an agent&apos;s own
            key return calldata for the agent to sign unless the demo key flags are on.
          </p>
          <div className={styles.tableWrap}>
            <table className={styles.tableWide}>
              <thead>
                <tr>
                  <th>TOOL</th>
                  <th>ROLE</th>
                  <th>SCOPE</th>
                  <th>EFFECT</th>
                </tr>
              </thead>
              <tbody>
                {MCP_TOOLS.map((t) => (
                  <tr key={t.name}>
                    <td className={styles.tool}>{t.name}</td>
                    <td>
                      {t.roles.map((role) => (
                        <span key={role} className={styles.role}>
                          <i style={{ background: ROLE_COLOR[role] }} />
                          {role}
                        </span>
                      ))}
                    </td>
                    <td className={styles.scope}>{t.scope}</td>
                    <td className={styles.effect}>{t.effect}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="read-api" data-doc-sec="read-api" className={styles.sec}>
          <h2>Read API</h2>
          <p className={styles.p}>
            The same server answers unauthenticated <code>GET</code> requests on <code>{API_URL}</code> for
            dashboards, including the admin console at <code>/admin</code>. It returns only hashes, addresses, amounts and
            states. Amounts are USDC base units as strings (6 decimals: <code>&quot;250000&quot;</code> is $0.25). Browser
            origins must be listed in <code>CORS_ORIGINS</code>.
          </p>
          <div className={styles.tableWrap}>
            <table className={styles.tableWide}>
              <thead>
                <tr>
                  <th>ENDPOINT</th>
                  <th>RETURNS</th>
                </tr>
              </thead>
              <tbody>
                {READ_API.map((r) => (
                  <tr key={r.path}>
                    <td className={styles.tool}>
                      {r.method} {r.path}
                    </td>
                    <td className={styles.effect}>{r.returns}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <CodeBlock title="GET /events · one AuditEvent">
{`{
  "v": 1, "type": "SpendCommitted", "seq": 42, "prevSeq": 41,
  "ts": "2026-11-07T12:04:31.000Z",
  "id": "0x…",                 `}<span className={styles.c}># receivable id</span>{`
  "spendId": "0x…", "amount": "800000", "merchant": "0.0.…",
  "agent": "0x…",              `}<span className={styles.c}># the calling agent</span>{`
  "hashscan": "https://hashscan.io/testnet/transaction/…",
  "hcsSeq": 214                `}<span className={styles.c}># same message on the HCS audit topic</span>{`
}`}
          </CodeBlock>
        </section>

        <section id="errors" data-doc-sec="errors" className={styles.sec}>
          <h2>Error codes</h2>
          <p className={styles.p}>
            The same names are used by the engine, the contracts and the MCP server, so a rejection reads the same
            wherever it is caught.
          </p>
          <div className={styles.errs}>
            {ERROR_CODES.map(([code, layer]) => (
              <div key={code} className={styles.err}>
                <code>{code}</code>
                <span>{layer}</span>
              </div>
            ))}
          </div>
          <p className={styles.p}>
            A contract revert outside this list is <code>CONTRACT_REVERTED</code>. The MCP server adds its own codes:
          </p>
          <div className={styles.tableWrap}>
            <table className={styles.tableWide}>
              <thead>
                <tr>
                  <th>CODE</th>
                  <th>MEANING</th>
                </tr>
              </thead>
              <tbody>
                {MCP_ERROR_CODES.map(([code, meaning]) => (
                  <tr key={code}>
                    <td className={styles.tool}>{code}</td>
                    <td className={styles.effect}>{meaning}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="config" data-doc-sec="config" className={styles.sec}>
          <h2>Configuration</h2>
          <div className={styles.rows}>
            {CONFIG.map(([k, v]) => (
              <div key={k} className={styles.cfg}>
                <span>{k}</span>
                <code>{v}</code>
              </div>
            ))}
          </div>
          <h3 className={styles.h3}>MCP server environment</h3>
          <div className={styles.tableWrap}>
            <table className={styles.tableWide}>
              <thead>
                <tr>
                  <th>VARIABLE</th>
                  <th>VALUE</th>
                  <th>USE</th>
                </tr>
              </thead>
              <tbody>
                {MCP_ENV.map(([name, dflt, use]) => (
                  <tr key={name}>
                    <td className={styles.tool}>{name}</td>
                    <td className={styles.scope}>{dflt}</td>
                    <td className={styles.effect}>{use}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className={styles.p}>Contract addresses are read from deployments/testnet/addresses.json on every call, never hard-coded.</p>
          <Link href="/" className={styles.back}>
            <span>
              <small>BACK TO</small>
              <b>Overview</b>
            </span>
            <span>↑</span>
          </Link>
        </section>
      </DocsShell>
    </>
  );
}
