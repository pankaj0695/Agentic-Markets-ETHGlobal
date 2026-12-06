import { AbsoluteFill, Composition, Folder, Series } from "remotion";
import { Background } from "./components/Background";
import split from "../public/rec/happy-split.json";
import { Accept, ACCEPT_DUR, Fund, FUND_DUR, Hire, HIRE_DUR, Idea, IDEA_DUR, Proof, PROOF_DUR, Reject, REJECT_DUR, Work, WORK_DUR } from "./scenes/LiveScenes";
import { Close, ColdOpen, Problem, UnderTheHood } from "./scenes/TitleScenes";
import { C, FPS, H, W } from "./theme";

/** The scenes in order, with their lengths in frames. The voiceover script is timed from the same list. */
export const SCENES: { id: string; dur: number; el: React.ReactNode }[] = [
  { id: "cold-open", dur: 240, el: <ColdOpen /> },
  { id: "problem", dur: 420, el: <Problem /> },
  { id: "idea", dur: IDEA_DUR, el: <Idea /> },
  { id: "hire", dur: HIRE_DUR, el: <Hire /> },
  { id: "fund", dur: FUND_DUR, el: <Fund /> },
  { id: "work", dur: WORK_DUR, el: <Work /> },
  { id: "accept", dur: ACCEPT_DUR, el: <Accept split={{ total: split.total, shares: split.shares.map((s: { label: string; detail: string; usd: number; color: string }) => ({ ...s, color: (C as Record<string, string>)[s.color] ?? s.color })) }} /> },
  { id: "proof", dur: PROOF_DUR, el: <Proof /> },
  { id: "reject", dur: REJECT_DUR, el: <Reject /> },
  { id: "under-the-hood", dur: 660, el: <UnderTheHood /> },
  { id: "close", dur: 480, el: <Close /> },
];

export const TOTAL = SCENES.reduce((a, s) => a + s.dur, 0);

export const Demo: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: C.bg }}>
    <Background />
    <Series>
      {SCENES.map((s) => (
        <Series.Sequence key={s.id} durationInFrames={s.dur} name={s.id}>
          {s.el}
        </Series.Sequence>
      ))}
    </Series>
  </AbsoluteFill>
);

const OneScene: React.FC<{ index: number }> = ({ index }) => (
  <AbsoluteFill style={{ backgroundColor: C.bg }}>
    <Background />
    {SCENES[index].el}
  </AbsoluteFill>
);

export const RemotionRoot: React.FC = () => (
  <>
    <Composition id="CredETHDemo" component={Demo} durationInFrames={TOTAL} fps={FPS} width={W} height={H} />
    {/* Each scene on its own, for previewing; `remotion compositions` also prints their lengths for the script. */}
    <Folder name="scenes">
      {SCENES.map((s, i) => (
        <Composition key={s.id} id={`scene-${String(i + 1).padStart(2, "0")}-${s.id}`} component={OneScene} defaultProps={{ index: i }} durationInFrames={s.dur} fps={FPS} width={W} height={H} />
      ))}
    </Folder>
  </>
);
