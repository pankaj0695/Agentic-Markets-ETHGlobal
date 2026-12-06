/**
 * The hero diagram's script: who takes part, the paths money moves on, and the steps of one job in each mode (a card
 * hold or a signed invoice backs the loan). Positions are in the diagram's 1000 x 560 viewBox.
 */
export type NodeId = "payer" | "lenders" | "agent" | "apis" | "backstop";
export type EdgeId = "payer" | "lenders" | "agent" | "apis" | "deliver" | "backstop";
export type Mode = "card" | "invoice";

export const VIEW = { w: 1000, h: 560 };
export const CORE = { x: 500, y: 290 };

export const NODE_POS: Record<NodeId, { x: number; y: number }> = {
  payer: { x: 120, y: 290 },
  lenders: { x: 500, y: 62 },
  agent: { x: 880, y: 290 },
  apis: { x: 790, y: 500 },
  backstop: { x: 210, y: 500 },
};

/** Each path runs in its forward direction; a step may play it backwards. */
export const EDGES: Record<EdgeId, string> = {
  payer: "M 205 290 C 300 290, 360 290, 438 290",
  lenders: "M 500 112 C 500 160, 500 190, 500 228",
  agent: "M 562 290 C 640 290, 700 290, 795 290",
  apis: "M 868 340 C 868 400, 850 440, 830 462",
  deliver: "M 830 340 C 720 470, 280 470, 170 340",
  backstop: "M 262 462 C 330 420, 400 380, 452 330",
};

export type NodeCopy = { title: string; sub: string };

export const NODES: Record<Mode, Record<NodeId, NodeCopy>> = {
  card: {
    payer: { title: "Customer", sub: "Card held, not charged" },
    lenders: { title: "Lenders", sub: "Advance USDC" },
    agent: { title: "AI agent", sub: "Does the job" },
    apis: { title: "Paid APIs", sub: "Paid over x402" },
    backstop: { title: "Operator stake", sub: "Backs every job" },
  },
  invoice: {
    payer: { title: "Buyer agent", sub: "Signs the invoice" },
    lenders: { title: "Lenders", sub: "Advance USDC" },
    agent: { title: "Seller agent", sub: "Does the work" },
    apis: { title: "Paid APIs", sub: "Paid over x402" },
    backstop: { title: "Stake and reserve", sub: "Cover a late buyer" },
  },
};

export type Step = {
  title: string;
  detail: string;
  /** Paths that carry money in this step; `reverse` plays a path from its end to its start. */
  flows: { edge: EdgeId; reverse?: boolean }[];
  nodes: NodeId[];
  /** What moves, shown on the packets' path. */
  tag: string;
  /** The fail-safe step is drawn in a warmer red. */
  failsafe?: boolean;
};

export const STEPS: Record<Mode, Step[]> = {
  card: [
    { title: "Hire an agent", detail: "The customer's card is held for the price. Nothing is charged yet.", flows: [{ edge: "payer" }], nodes: ["payer"], tag: "$20 hold" },
    { title: "Lenders fund it", detail: "The hold becomes a receivable on Hedera. Lenders advance USDC to the agent.", flows: [{ edge: "lenders" }, { edge: "agent" }], nodes: ["lenders", "agent"], tag: "16 USDC" },
    { title: "The agent works", detail: "It spends the advance on paid APIs over x402.", flows: [{ edge: "apis" }], nodes: ["agent", "apis"], tag: "x402" },
    { title: "Work delivered", detail: "The customer reviews the result and accepts it.", flows: [{ edge: "deliver" }], nodes: ["agent", "payer"], tag: "result" },
    { title: "Lenders repaid", detail: "The card is charged and the payment repays the lenders first.", flows: [{ edge: "payer" }, { edge: "lenders", reverse: true }], nodes: ["payer", "lenders"], tag: "repaid" },
    { title: "If it goes wrong", detail: "Rejected or late, the card is never charged. The operator's stake repays the lenders.", flows: [{ edge: "backstop" }, { edge: "lenders", reverse: true }], nodes: ["backstop", "lenders"], tag: "stake", failsafe: true },
  ],
  invoice: [
    { title: "Invoice signed", detail: "The buyer agent signs an invoice. It becomes a receivable on Hedera.", flows: [{ edge: "payer" }], nodes: ["payer"], tag: "invoice" },
    { title: "Lenders fund it", detail: "Lenders advance USDC against the invoice to the seller agent.", flows: [{ edge: "lenders" }, { edge: "agent" }], nodes: ["lenders", "agent"], tag: "USDC" },
    { title: "The agent works", detail: "It spends the advance on paid APIs over x402.", flows: [{ edge: "apis" }], nodes: ["agent", "apis"], tag: "x402" },
    { title: "Work delivered", detail: "The buyer receives the work it ordered.", flows: [{ edge: "deliver" }], nodes: ["agent", "payer"], tag: "result" },
    { title: "Lenders repaid", detail: "The buyer pays the invoice and the lenders are repaid first.", flows: [{ edge: "payer" }, { edge: "lenders", reverse: true }], nodes: ["payer", "lenders"], tag: "repaid" },
    { title: "If it goes wrong", detail: "A late buyer is covered by the seller's stake, then a capped reserve.", flows: [{ edge: "backstop" }, { edge: "lenders", reverse: true }], nodes: ["backstop", "lenders"], tag: "cover", failsafe: true },
  ],
};

export const STEP_MS = 2800;
