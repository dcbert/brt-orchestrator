import { act } from "@testing-library/react";

// jsdom moves through the history and fires hashchange in later tasks (setImmediate): one for a link, two for a Back,
// two more for a Back that the leave question undoes. A fixed time is too short on a busy machine; the queue is in order.
export const settleHistory = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
  });
