<script setup lang="ts">
import { nextTick, ref, useTemplateRef } from "vue";
import { useLinks } from "./links.ts";
import Mark from "./Mark.vue";
import { cent } from "./run.ts";

defineProps<{ choice: 112 | 113 | undefined }>();
const step = defineModel<string>("step");
const { page } = useLinks();
const { change, choices } = cent;
const steps = useTemplateRef("steps");
const words = ref("Round down, in the customer’s favour.");
const BACK = ["Prepare", "Build", "Check", "Review", "You"];
let shownAt = 0;

async function go(to: string) {
  // As on the page of BRT: a double click does not answer the next question.
  if (performance.now() - shownAt < 500) return;
  shownAt = performance.now();
  step.value = to;
  await nextTick();
  const el = steps.value?.querySelector<HTMLElement>(`[data-step=${to}]`);
  el?.focus({ preventScroll: true });
  // A shorter step can leave its first line above the window.
  if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: "center" });
}
</script>

<template>
  <section id="you" class="you">
    <div class="page">
      <span class="me" aria-hidden="true"><Mark kind="need" class="person" /><Mark kind="approved" class="tick" /></span>
      <div ref="steps" class="steps" role="group" aria-label="Your decision">
        <h2 tabindex="-1">You</h2>
        <div data-step="rounding" class="step" tabindex="-1" :hidden="step !== 'rounding'">
          <p class="ask-you">The agent decided this without you. Is it fine?</p>
          <h3>{{ choices[0] }}</h3>
          <p class="remark">
            <template v-if="choice === 112">At the top you said 112. The agent made it 113.</template>
            <template v-else-if="choice === 113">At the top you said 113, like the agent.</template>
            <template v-else>You are the last station.</template>
          </p>
          <p class="buttons needs-script">
            <button type="button" class="btn main" @click="go('code')">Accept</button>
            <button type="button" class="btn" @click="go('change')">Change…</button>
          </p>
        </div>

        <div data-step="change" class="step" tabindex="-1" :hidden="step !== 'change'">
          <p class="ask-you"><label for="words">What should the agent do?</label></p>
          <textarea id="words" v-model="words" rows="3" autocomplete="off"></textarea>
          <p class="hint">This is a demonstration. Your text stays in this page.</p>
          <p class="buttons">
            <button type="button" class="btn main" @click="go('sent')">Send to the agent</button>
            <button type="button" class="btn" @click="go('rounding')">Cancel</button>
          </p>
        </div>

        <div data-step="sent" class="step long" tabindex="-1" :hidden="step !== 'sent'">
          <p class="ask-you">Your words go back to Build.</p>
          <h3>Then Check and Review run again, on the new change.</h3>
          <div class="back" aria-hidden="true">
            <i class="loop"></i>
            <span v-for="name in BACK" :key="name" :data-at="name"><i class="sq"><Mark v-if="name === 'Prepare'" kind="past" /><Mark v-if="name === 'You'" kind="need" /></i>{{ name }}</span>
          </div>
          <p class="remark">And it comes back to you. In the recorded run we accepted, so this page has nothing more to show here.</p>
          <p class="buttons"><button type="button" class="btn" @click="go('rounding')">Take it back</button></p>
        </div>

        <div data-step="code" class="step long" tabindex="-1" :hidden="step !== 'code'">
          <p class="ask-you">One more. The agent decided this without you. Is it fine?</p>
          <h3>{{ choices[1] }}</h3>
          <p class="buttons needs-script"><button type="button" class="btn main" @click="go('approve')">Accept</button></p>
        </div>

        <div data-step="approve" class="step" tabindex="-1" :hidden="step !== 'approve'">
          <p class="ask-you">Two choices answered, two files to read, {{ change.lines }} lines.</p>
          <h3>Now the change is yours to approve.</h3>
          <p class="remark">The agent wrote the list of its choices. It can be incomplete, so BRT shows you every file.</p>
          <p class="buttons needs-script"><button type="button" class="btn main" @click="go('approved')">Approve and keep</button></p>
        </div>

        <div data-step="approved" class="step" tabindex="-1" :hidden="step !== 'approved'">
          <p class="ask-you">Approved by you.</p>
          <h3>You get the version that was checked.</h3>
          <p class="remark">From a GitHub issue or a Jira ticket it becomes a pull request. From a typed task, like this one, a file you apply yourself.</p>
          <p class="more"><a :href="page('Evaluate a run')">Evaluate a run</a></p>
        </div>
      </div>
      <span class="giant" aria-hidden="true"><Mark kind="need" class="person" view="3.2 2.8 9.6 10.2" /><Mark kind="approved" class="tick" /></span>
    </div>
  </section>
</template>
