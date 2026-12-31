<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, useTemplateRef } from "vue";
import { useData } from "vitepress";
import { flight, type Flight } from "./flight.ts";
import { goTo } from "./go.ts";
import { useLinks } from "./links.ts";

const { frontmatter } = useData();
const { repo, page } = useLinks();
const choice = defineModel<112 | 113>("choice");
const flying = defineModel<boolean>("flying");
// Each sentence starts on a line of its own, and no line ends with "it".
const headline = computed(() => (frontmatter.value.hero?.text ?? "").replace(/(?<= it| is) /g, "\u00a0").split(/(?<=\.) /));
const tile = useTemplateRef("tile");
const turn = useTemplateRef("turn");
const filled = useTemplateRef("filled");
let line: Flight | undefined;

onMounted(() => {
  if (tile.value && turn.value && filled.value) line = flight(tile.value, turn.value, filled.value, (on) => (flying.value = on));
});
onBeforeUnmount(() => line?.stop());

function choose(cents: 112 | 113) {
  if (choice.value === undefined) line?.go();
  choice.value = cents;
}
</script>

<template>
  <section class="hero">
    <div class="page">
      <div class="hero-words">
        <h1><span v-for="sentence in headline" :key="sentence">{{ sentence }} </span></h1>
        <p class="lead">
          BRT Orchestrator is a self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.
        </p>
        <p class="go">
          <a class="btn main" :href="page('Quick start')">Quick start</a>
          <a :href="repo">Source on GitHub</a>
        </p>
        <p class="small">Beta. Linux with Docker. Apache-2.0. <a href="#what-leaves-your-machine">What leaves your machine?</a></p>
      </div>
      <div class="question">
        <div class="sum" role="img" aria-label="125 cents minus 12.5 cents is 112.5 cents.">
          <span class="what">One mint, in cents</span><span class="whole">125</span><span class="part"></span>
          <span class="what">SAVE10, 10 percent off</span><span class="whole">−12</span><span class="part">.5</span>
          <span class="rule"></span>
          <span class="whole total">{{ choice ?? 112 }}</span><span class="part total"><span class="gap"><span ref="tile" class="tile">.5</span></span></span>
        </div>
        <div class="ask" role="group" aria-labelledby="ask">
          <p id="ask">What should the customer pay?</p>
          <button v-for="cents in [112, 113] as const" :key="cents" type="button" class="btn" :class="cents === 112 ? 'down' : 'up'" :aria-pressed="choice === cents" @click="choose(cents)">
            {{ cents }}
          </button>
        </div>
        <!-- vp-raw: VitePress leaves the click on the link to this component. -->
        <p class="answer needs-script vp-raw" role="status">
          <template v-if="choice === undefined">An agent got this ticket. The ticket does not say how to round.</template>
          <template v-else>
            <strong v-if="choice === 112">The agent made it 113. It did not ask first, and all five tests passed.</strong>
            <strong v-else>The agent made it 113 too. It did not ask first. This time you agree.</strong>
            {{ " " }}<a href="#look" @click.prevent="goTo('look', true)">Follow the half cent</a>
          </template>
        </p>
        <p class="answer without-script">
          <strong>The agent made it 113. It did not ask first, and all five tests passed.</strong> <a href="#look">Follow the half cent</a>
        </p>
      </div>
      <div ref="turn" class="turn" aria-hidden="true"><i class="thin"></i><i ref="filled" class="full"></i></div>
    </div>
  </section>
</template>
