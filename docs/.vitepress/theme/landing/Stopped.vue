<script setup lang="ts">
import { useLinks } from "./links.ts";
import Mark from "./Mark.vue";
import Picture from "./Picture.vue";
import { payments } from "./run.ts";

const { page } = useLinks();
const { agentSaid, cents, reviewSaid, tests, title } = payments;
const once = (cents / 100).toFixed(2);
const twice = ((2 * cents) / 100).toFixed(2);
const sizes = [
  { at: "large", size: "", width: 1360, height: 1220 },
  { at: "narrow", size: "-phone", width: 680, height: 1448 },
];
</script>

<template>
  <section class="stopped night">
    <div class="page">
      <div class="top">
        <h2><span>{{ tests }} of {{ tests }} tests pass.</span> <span>Kim would pay twice.</span></h2>
        <p>This ticket moves more than half a cent: “{{ title }}.” Kim is a customer in a small shop that we made for it.</p>
      </div>

      <ol class="orders">
        <li><i class="sq" data-at="fails"><Mark kind="failed" /></i><i class="way first"></i><p data-at="fails"><b>Kim’s old order.</b> The payment fails.</p></li>
        <li><i class="sq" data-at="support"><Mark kind="failed" /></i><i class="way down"></i><p data-at="support">Support tries again. It fails.</p></li>
        <li>
          <i class="sq" data-at="new"><Mark kind="past" /></i><i class="way second"></i>
          <p data-at="new"><b>Kim’s new order,</b> with another card. Paid.</p>
          <p class="amount" data-at="paid">{{ once }}</p>
        </li>
        <li><i class="live"></i><p class="small" data-at="live">The change goes live.</p></li>
        <li><i class="thin"></i><p class="claim"><span>The agent:</span> “{{ agentSaid }}”</p></li>
        <li>
          <i class="way again"></i>
          <p data-at="again">The job tries again. This time it works.</p>
          <p class="amount hit" data-at="charged" :data-t="once">{{ once }}</p>
        </li>
        <li><i class="rule"></i><p class="amount" data-at="twice"><span class="said-only">Kim pays </span>{{ twice }}</p></li>
        <li><p class="claim review"><span>The review:</span> “{{ reviewSaid }}”</p></li>
      </ol>

      <div class="after">
        <div>
          <h3 class="caption">BRT stopped and asked a person.</h3>
          <p>We tried the change after the run, and Kim paid twice. The person asked for two changes. One solved this, the other brought back a rare problem. A second round closed most of that, and the person approved with rare cases still open.</p>
          <p>In another run, with a plan first, the review missed the same danger.</p>
          <p class="more"><a :href="page('A harder example')">The whole run, with its limits</a></p>
        </div>
        <div>
          <Picture
            name="payments-board"
            :sizes="sizes"
            alt="The Board of BRT at this moment. One run needs you, and it has stopped: Retry failed payments automatically. The reviewer still found 1 blocker after 1 round of fixes. Under it stand the words of the agent, that such an order is never charged by the job, the blocker, three decisions of the agent and the button Decide what happens."
          />
          <p class="small">The Board lists stopped runs first, then the longest wait.</p>
        </div>
      </div>
    </div>
  </section>
</template>
