<script setup lang="ts">
import { useLinks } from "./links.ts";
import Mark from "./Mark.vue";

const { page } = useLinks();
const places = [
  { id: "plan", name: "Also before the code", note: "Off until you switch it on." },
  { id: "end", name: "Before the pull request", note: "This is the default." },
  { id: "rule", name: "Only when a rule stops it", note: "Experimental, off by default." },
];
const STATIONS = ["Prepare", "Build", "Check", "Review", "You"];
</script>

<template>
  <section class="stand">
    <div class="page">
      <h2 id="stand">Where do you want to stand?</h2>
      <div class="choice">
        <fieldset aria-labelledby="stand">
          <label v-for="place in places" :key="place.id">
            <input type="radio" name="stand" :value="place.id" :checked="place.id === 'end'" autocomplete="off" />
            <span class="box" aria-hidden="true"></span>
            <span class="name">{{ place.name }}</span>
            <small>{{ place.note }}</small>
          </label>
        </fieldset>
        <div class="says" aria-live="polite">
          <div data-place="plan">
            <p>The agent writes a short plan first, with its questions. You approve the plan before it writes code.</p>
            <p class="small">Here it could have asked about the half cent at the start. At the end, the evaluation page shows the plan next to the change. A run with a plan is never delivered automatically.</p>
            <p class="more"><a :href="page('Approve a plan first')">Approve a plan first</a></p>
          </div>
          <div data-place="end">
            <p>A ticket run stops once, at the end. You approve the change, send it back or discard it.</p>
            <p class="more"><a :href="page('Evaluate a run')">Evaluate a run</a></p>
          </div>
          <div data-place="rule">
            <p>Automatic delivery. Switched on for the server and for a repo, it lets BRT merge a change without a person when the change passes every rule. All others wait for you.</p>
            <p class="small">
              Our half cent would have waited: it passes 7 of 8 rules, but the agent had listed open choices. Calculated with BRT’s rules, with sample data. By default BRT only records the result. A passed rule does not prove that a change is right.
            </p>
            <p class="more"><a :href="page('Automatic delivery')">Automatic delivery</a></p>
          </div>
        </div>
      </div>
      <ol class="big-line">
        <li v-for="name in STATIONS" :key="name" :data-at="name">
          <span class="sq" aria-hidden="true"><Mark v-if="name !== 'You'" kind="past" /><Mark v-if="name === 'Prepare' || name === 'You'" class="person" kind="need" /></span>
          <span class="name">{{ name }}</span>
          <small v-if="name === 'Prepare'" data-place="plan">you approve the plan</small>
          <template v-if="name === 'You'">
            <small data-place="plan">you approve the change</small>
            <small data-place="end">you approve the change</small>
            <small data-place="rule">if a rule stops it</small>
          </template>
        </li>
      </ol>
    </div>
  </section>
</template>
