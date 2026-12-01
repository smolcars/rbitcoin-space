import type { Accessor } from "solid-js";
import { DifficultyAdjustment } from "../../components/Difficulty";
import { SectionHeader } from "../../components/SectionHeader";
import type { Network } from "../../lib/network";
import { DifficultyBars } from "./DifficultyBars";

/** The difficulty adjustment, as a section of the home page: the period drawn as bars. */
export function DifficultyPanel(props: { network: Network; tip: Accessor<string | undefined> }) {
  return (
    <section class="home-difficulty" aria-labelledby="difficulty-title">
      <SectionHeader title="Difficulty adjustment" id="difficulty-title" />
      <DifficultyAdjustment
        network={props.network}
        tip={props.tip}
        picture={(answer, tip) => (
          <DifficultyBars network={props.network} answer={answer} tip={tip} />
        )}
      />
    </section>
  );
}
