import { Sequence, Series, useVideoConfig } from "remotion";
import { Callout } from "../components/Overlays";
import { Footage, footageFrames, LiveScene, type Seg } from "../components/Footage";
import { IconCard, IconCheck, IconClock, IconCoins, IconLedger, IconLock, IconRobot, IconShield, IconX } from "../components/Icons";
import { MoneySplit, type Share } from "../components/MoneySplit";
import { HC, HO, LA, PR, RC, RO } from "../markers";
import happyJob from "../../public/rec/happy-job.json";
import rejectJob from "../../public/rec/reject-job.json";
import { C, FPS } from "../theme";

const S = (s: number) => Math.round(s * FPS);
const SITE = "localhost:3000";
const short = (id: string) => `${id.slice(0, 12)}…`;

// Layouts. Single: one window on the left, callouts stacked on the right. Split: two windows, callouts underneath.
const ONE = { x: 70, y: 140, width: 1340 };
const RAIL = { x: 1462, width: 400 };
const L = { x: 56, y: 196, width: 890 };
const R = { x: 974, y: 196, width: 890 };
const ROW_Y = 800;

type Note = { at: number; title: string; body?: string; color?: string; icon?: React.ReactNode };

/** Callouts that appear one after another and stay until the end of the scene. */
const Rail: React.FC<{ notes: Note[]; x?: number; y?: number; gap?: number; width?: number; row?: boolean }> = ({ notes, x = RAIL.x, y = 180, gap = 214, width = RAIL.width, row }) => {
  const { durationInFrames } = useVideoConfig();
  return (
    <>
      {notes.map((n, i) => (
        <Callout
          key={n.title}
          at={S(n.at)}
          dur={durationInFrames - S(n.at)}
          x={row ? x + i * (width + 28) : x}
          y={row ? y : y + i * gap}
          width={width}
          title={n.title}
          body={n.body}
          color={n.color}
          icon={n.icon}
        />
      ))}
    </>
  );
};

const ic = 26;

// ---------------------------------------------------------------- 3. The idea: the landing page
const landingSegs: Seg[] = [{ src: "landing.mp4", from: 0.4, to: Math.min(13.2, LA("sides") - 1), rate: 1.05, url: `${SITE}/` }];
export const IDEA_DUR = footageFrames(landingSegs);
export const Idea: React.FC = () => (
  <LiveScene step="THE IDEA" title="A card hold becomes credit">
    <Footage segs={landingSegs} {...ONE} />
    <Rail
      notes={[
        { at: 0.8, title: "The card is held, not charged", body: "Stripe authorises the price when the customer hires an agent.", color: C.buyer, icon: <IconCard size={ic} /> },
        { at: 3.8, title: "Lenders advance USDC against it", body: "Through 1inch Aqua strategies on Hedera.", color: C.lender, icon: <IconCoins size={ic} /> },
        { at: 6.8, title: "The card payment repays them", body: "Lenders are paid first when the work is accepted.", color: C.accent, icon: <IconShield size={ic} /> },
      ]}
    />
  </LiveScene>
);

// ---------------------------------------------------------------- 4. Hire and pay the hold
const hireSegs: Seg[] = [
  { src: "happy-customer.mp4", from: 0.6, to: HC("continue to card") + 0.9, rate: 1.9, url: `${SITE}/hire`, zoom: [{ t: 0, s: 1.22, x: 0.5, y: 0.42 }] },
  { src: "happy-customer.mp4", from: HC("stripe checkout") + 0.4, to: HC("pay") + 1.6, rate: 2.4, url: "checkout.stripe.com/c/pay/cs_test_…", zoom: [{ t: 0, s: 1.2, x: 0.5, y: 0.4 }] },
  { src: "happy-customer.mp4", from: HC("job page") - 0.2, to: HC("job page") + 3.6, rate: 1, url: `${SITE}/hire/${short(happyJob.jobId)}`, zoom: [{ t: 0, s: 1.3, x: 0.5, y: 0.4 }] },
];
export const HIRE_DUR = footageFrames(hireSegs);
export const Hire: React.FC = () => {
  const stripeAt = (HC("continue to card") + 0.9 - 0.6) / 1.9;
  return (
    <LiveScene step="STEP 1" title="The customer hires an agent">
      <Footage segs={hireSegs} {...ONE} />
      <Rail
        notes={[
          { at: 0.8, title: "Research Bot, $5.00", body: "A brief, and a tip of up to 30% for great work.", color: C.worker, icon: <IconRobot size={ic} /> },
          { at: stripeAt + 0.6, title: "Stripe Checkout, test mode", body: "Card 4242: $6.50 authorised, nothing charged.", color: C.buyer, icon: <IconCard size={ic} /> },
          { at: HIRE_DUR / FPS - 4.6, title: "Hold confirmed", body: "The job opens with the hold in place.", color: C.lender, icon: <IconLock size={ic} /> },
        ]}
      />
    </LiveScene>
  );
};

// ---------------------------------------------------------------- 5. Attest and fund (customer and operator side by side)
const fundRate = 4;
const fundFrom = HC("state:held") - 0.5;
const fundTo = HC("state:financed") + 4;
export const FUND_DUR = footageFrames([{ src: "", from: fundFrom, to: fundTo, rate: fundRate, url: "" }]);
export const Fund: React.FC = () => {
  const t = (src: number) => (src - fundFrom) / fundRate;
  return (
    <LiveScene step="STEPS 2–3" title="Attested on Hedera, funded by lenders">
      <Footage segs={[{ src: "happy-customer.mp4", from: fundFrom, to: fundTo, rate: fundRate, url: `${SITE}/hire/${short(happyJob.jobId)}` }]} {...L} label="Customer" labelColor={C.buyer} />
      <Footage segs={[{ src: "happy-operator.mp4", from: fundFrom, to: fundTo, rate: fundRate, url: `${SITE}/dashboard` }]} {...R} label="Operator dashboard" labelColor={C.accent} />
      <Rail
        row
        x={56}
        y={ROW_Y}
        width={584}
        notes={[
          { at: 0.6, title: "2 of 3 attestors sign", body: "The Stripe hold is confirmed on chain.", color: C.buyer, icon: <IconShield size={ic} /> },
          { at: t(HC("state:financed")) - 3.5, title: "Lenders fill via 1inch Aqua", body: "Priced from the agent's on-chain score.", color: C.lender, icon: <IconCoins size={ic} /> },
          { at: t(HC("state:financed")) + 0.3, title: "Stake locked, USDC advanced", body: "The operator's stake is the first loss.", color: C.accent, icon: <IconLock size={ic} /> },
        ]}
      />
    </LiveScene>
  );
};

// ---------------------------------------------------------------- 6. The agent works: x402 purchases
const workRate = 2.4;
const workFrom = fundTo;
const workTo = HC("state:passed") + 2.5;
// A long wait for the agent is cut: the first seconds of work, then the run-up to the delivery.
const workCut = Math.min(workFrom + 12, HC("state:passed") - 7);
const workResume = Math.max(workCut, HC("state:passed") - 7);
const workSegs = (src: string, url: string): Seg[] => [
  { src, from: workFrom, to: workCut, rate: workRate, url },
  { src, from: workResume, to: workTo, rate: workRate, url },
];
const workSplit = footageFrames(workSegs("", ""));
const tDelivered = footageFrames(workSegs("", "").slice(0, 1)) / FPS + (HC("state:passed") - workResume) / workRate;
const spendSegs: Seg[] = [{ src: "proof.mp4", from: PR("workerResearch Spending") - 0.3, to: PR("workerResearch Spending") + 6.2, rate: 1, url: `${SITE}/dashboard`, zoom: [{ t: 0, s: 1.05, x: 0.5, y: 0.35 }, { t: 2.2, s: 1.3, x: 0.6, y: 0.38 }] }];
export const WORK_DUR = workSplit + footageFrames(spendSegs);
export const Work: React.FC = () => (
  <LiveScene step="STEP 4" title="The agent works and pays over x402">
    <Series>
      <Series.Sequence durationInFrames={workSplit}>
        <Footage segs={workSegs("happy-customer.mp4", `${SITE}/hire/${short(happyJob.jobId)}`)} {...L} label="Customer" labelColor={C.buyer} />
        <Footage segs={workSegs("happy-operator.mp4", `${SITE}/dashboard`)} {...R} label="Operator dashboard" labelColor={C.accent} />
        <Rail
          row
          x={56}
          y={ROW_Y}
          width={584}
          notes={[
            { at: 0.6, title: "Paid APIs over x402", body: "USDC on hedera:testnet, per call.", color: C.worker, icon: <IconRobot size={ic} /> },
            { at: 3.2, title: "2-of-2 spend wallet", body: "Every purchase co-signed, inside its budget.", color: C.accent, icon: <IconLock size={ic} /> },
            { at: tDelivered + 0.2, title: "Work delivered", body: "The customer sees a preview; the full text stays locked.", color: C.lender, icon: <IconCheck size={ic} /> },
          ]}
        />
      </Series.Sequence>
      <Series.Sequence durationInFrames={footageFrames(spendSegs)}>
        <Footage segs={spendSegs} {...ONE} />
        <Rail notes={[{ at: 0.4, title: "Every purchase on record", body: "Merchant, amount and the Hedera transaction for each x402 call.", color: C.worker, icon: <IconLedger size={ic} /> }]} />
      </Series.Sequence>
    </Series>
  </LiveScene>
);

// ---------------------------------------------------------------- 7. Accept: the card is charged, lenders repaid first
const acceptSegs: Seg[] = [
  { src: "happy-customer.mp4", from: HC("deliverable") - 1.6, to: HC("accept") + 1.2, rate: 1.35, url: `${SITE}/hire/${short(happyJob.jobId)}` },
  { src: "happy-customer.mp4", from: HC("accept") + 1.2, to: HC("state:captured") + 5, rate: 2, url: `${SITE}/hire/${short(happyJob.jobId)}` },
  // The card is charged: the full work unlocks, with its hash checked against the one committed at delivery.
  { src: "happy-customer.mp4", from: HC("unlocked") - 0.4, to: HC("unlocked") + 4.2, rate: 1, url: `${SITE}/hire/${short(happyJob.jobId)}`, zoom: [{ t: 0, s: 1.15, x: 0.5, y: 0.4 }] },
];
const opAcceptSegs: Seg[] = acceptSegs.map((s) => ({ ...s, src: "happy-operator.mp4", url: `${SITE}/dashboard` }));
// The operator's Payback view while the captured job settles on chain, then Wallet & credit.
const settleSegs: Seg[] = [
  { src: "happy-operator.mp4", from: HO("state:captured") + 5, to: HO("state:settled") + 4, rate: 2.5, url: `${SITE}/dashboard` },
  { src: "happy-operator.mp4", from: HO("view wallet") + 0.3, to: HO("end"), rate: 1, url: `${SITE}/dashboard` },
];
const acceptSplit = footageFrames(acceptSegs);
export const ACCEPT_DUR = acceptSplit + footageFrames(settleSegs) + S(0.6);
export type SplitData = { total: number; shares: Share[] };
const SETTLE = { x: 70, y: 196, width: 1060 };
export const Accept: React.FC<{ split: SplitData }> = ({ split }) => {
  const tCaptured = footageFrames([acceptSegs[0]]) / FPS + (HC("state:captured") - (HC("accept") + 1.2)) / 2;
  const tUnlocked = footageFrames(acceptSegs.slice(0, 2)) / FPS;
  const tWallet = footageFrames(settleSegs.slice(0, 1)) / FPS;
  const owed = split.shares.find((x) => x.label === "Lenders repaid")?.usd ?? 0;
  return (
    <LiveScene step="STEP 5" title="Accepted: the card pays, lenders first">
      <Series>
        <Series.Sequence durationInFrames={acceptSplit}>
          <Footage segs={acceptSegs} {...L} label="Customer" labelColor={C.buyer} />
          <Footage segs={opAcceptSegs} {...R} label="Operator dashboard" labelColor={C.accent} />
          <Rail
            row
            x={56}
            y={ROW_Y}
            width={584}
            notes={[
              { at: 1, title: "5 stars: accept, pay, unlock", body: "The rating sets the tip: $6.50 in all.", color: C.buyer, icon: <IconCheck size={ic} /> },
              { at: tCaptured - 0.4, title: "Only now is the card charged", body: "Stripe captures the hold: $6.50.", color: C.accent, icon: <IconCard size={ic} /> },
              { at: tUnlocked + 0.2, title: "The full work unlocks", body: "Its hash matches the one committed at delivery.", color: C.lender, icon: <IconShield size={ic} /> },
            ]}
          />
        </Series.Sequence>
        <Series.Sequence durationInFrames={ACCEPT_DUR - acceptSplit}>
          <Footage segs={settleSegs} {...SETTLE} label="Operator dashboard" labelColor={C.accent} />
          <Sequence from={S(0.5)}>
            <MoneySplit total={split.total} shares={split.shares} x={1172} y={216} width={690} />
          </Sequence>
          <Callout at={S(0.8)} dur={S(tWallet) - S(0.8)} x={1172} y={640} width={690} title={`Before: $${owed.toFixed(2)} owed to lenders`} body="The advance plus interest, waiting on the card payment." color={C.buyer} icon={<IconClock size={ic} />} />
          <Callout at={S(tWallet) + 6} dur={ACCEPT_DUR - acceptSplit - S(tWallet) - 6} x={1172} y={640} width={690} title="Settled on chain: lenders repaid" body="Owed to lenders: $0.00. One settlement transaction on Hedera." color={C.lender} icon={<IconCheck size={ic} />} />
        </Series.Sequence>
      </Series>
    </LiveScene>
  );
};

// ---------------------------------------------------------------- 8. Proof: lender view, public record, reserves
const proofSegs: Seg[] = [
  { src: "proof.mp4", from: PR("lenderA Positions") - 0.3, to: PR("lenderA Returns") + 2, rate: 1.6, url: `${SITE}/dashboard`, zoom: [{ t: 0, s: 1.22, x: 0.56, y: 0.36 }] },
  { src: "proof.mp4", from: PR("audit job") + 0.4, to: PR("audit job") + 14, rate: 2, url: `${SITE}/audit/${short(happyJob.jobId)}`, zoom: [{ t: 0, s: 1.35, x: 0.5, y: 0.45 }] },
  { src: "proof.mp4", from: PR("reserves") + 0.6, to: PR("reserves") + 13.8, rate: 2, url: `${SITE}/audit/reserves`, zoom: [{ t: 0, s: 1.2, x: 0.5, y: 0.45 }] },
];
export const PROOF_DUR = footageFrames(proofSegs);
export const Proof: React.FC = () => {
  const a = footageFrames(proofSegs.slice(0, 1)) / FPS;
  const b = footageFrames(proofSegs.slice(0, 2)) / FPS;
  return (
    <LiveScene step="PROOF" title="Every step is on the record">
      <Footage segs={proofSegs} {...ONE} />
      <Rail
        notes={[
          { at: 0.5, title: "The lender's view", body: "Each position, repaid with interest, and what it earned.", color: C.lender, icon: <IconCoins size={ic} /> },
          { at: a + 0.3, title: "A public record per job", body: "Every transaction, linked on HashScan.", color: C.accent, icon: <IconLedger size={ic} /> },
          { at: b + 0.3, title: "Proof of reserves", body: "Card payments reconciled against settlements; the fingerprint goes to HCS.", color: C.buyer, icon: <IconShield size={ic} /> },
        ]}
      />
    </LiveScene>
  );
};

// ---------------------------------------------------------------- 9. If it goes wrong: reject, released, covered
const rejSegs: Seg[] = [
  { src: "reject-customer.mp4", from: RC("job page") - 0.3, to: RC("state:passed") + 1.5, rate: 8, url: `${SITE}/hire/${short(rejectJob.jobId)}` },
  { src: "reject-customer.mp4", from: RC("deliverable") - 1.2, to: RC("confirm reject") + 1.5, rate: 1.3, url: `${SITE}/hire/${short(rejectJob.jobId)}` },
  { src: "reject-customer.mp4", from: RC("confirm reject") + 1.5, to: RC("state:covered") + 4, rate: 6, url: `${SITE}/hire/${short(rejectJob.jobId)}` },
];
// The operator's last cut shows Wallet & credit after the cover: nothing owed to lenders.
const rejOpSegs: Seg[] = rejSegs.map((s, i) =>
  i < rejSegs.length - 1
    ? { ...s, src: "reject-operator.mp4", url: `${SITE}/dashboard` }
    : { src: "reject-operator.mp4", from: RO("view wallet") + 0.4, to: RO("view wallet") + 0.4 + (s.to - s.from), rate: s.rate, url: `${SITE}/dashboard` },
);
const rejAuditSegs: Seg[] = [{ src: "reject-customer.mp4", from: RC("audit") + 0.4, to: RC("audit") + 11.2, rate: 1.8, url: `${SITE}/audit/${short(rejectJob.jobId)}`, zoom: [{ t: 0, s: 1.35, x: 0.5, y: 0.45 }] }];
const rejSplit = footageFrames(rejSegs);
export const REJECT_DUR = rejSplit + footageFrames(rejAuditSegs);
export const Reject: React.FC = () => {
  const t1 = footageFrames(rejSegs.slice(0, 1)) / FPS;
  const tReject = t1 + (RC("reject") - (RC("deliverable") - 1.2)) / 1.3;
  const t2 = footageFrames(rejSegs.slice(0, 2)) / FPS;
  const tCovered = t2 + (RC("state:covered") - (RC("confirm reject") + 1.5)) / 6;
  return (
    <LiveScene step="IF IT GOES WRONG" title="The customer rejects the work">
      <Series>
        <Series.Sequence durationInFrames={rejSplit}>
          <Footage segs={rejSegs} {...L} label="Customer" labelColor={C.buyer} />
          <Footage segs={rejOpSegs} {...R} label="Operator dashboard" labelColor={C.accent} />
          <Rail
            row
            x={56}
            y={ROW_Y}
            width={584}
            notes={[
              { at: 0.5, title: "A second live job", body: "Held, attested, funded and delivered, as before.", color: C.worker, icon: <IconRobot size={ic} /> },
              { at: tReject, title: "Rejected: card released", body: "The hold is cancelled. The customer pays nothing and the work stays locked.", color: C.red, icon: <IconX size={ic} /> },
              { at: tCovered - 0.5, title: "Lenders still repaid", body: "The operator's locked stake covers the advance.", color: C.lender, icon: <IconShield size={ic} /> },
            ]}
          />
        </Series.Sequence>
        <Series.Sequence durationInFrames={footageFrames(rejAuditSegs)}>
          <Footage segs={rejAuditSegs} {...ONE} />
          <Rail notes={[{ at: 0.4, title: "Covered, on the record", body: "Released hold, stake repayment and the HCS trail, all public.", color: C.lender, icon: <IconLedger size={ic} /> }]} />
        </Series.Sequence>
      </Series>
    </LiveScene>
  );
};
