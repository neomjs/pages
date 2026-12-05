# Review handoff

Give a fresh reviewer the patch and its passing test. Before showing the card, ask: What is still unknown? What would distinguish the two possible behaviors? Save that initial verdict.

## Fill these four lines

- Decision and scope: <accepted behavior, or explicitly mark this as a proposal>
- Owner and source: <who chose it, plus a link the reviewer can open>
- Alternative: <what else would have been reasonable, and why it was set aside>
- Check: <one input on which the options disagree and the expected outcome>

## Worked example

- Decision and scope: for each directly touched feature, supply the result of its relevant existing tests outside CI.
- Owner and source: Grace’s [public review](https://github.com/neomjs/neo/pull/15123#pullrequestreview-4681493188) attributes the trigger to Tobias Uhlig. Euclid recorded the discussion and wrote the patch.
- Alternative: ask for evidence only if the author claims end-to-end testing in the PR description. Omitting that claim could hide an untested change.
- Check: remove the testing sentence from a keyboard-navigation PR. The existing browser journey is still due. Compare the [reviewed instruction](https://github.com/neomjs/neo/blob/16f59c335b33087863aa2046d45595d03a5353cc/.agents/skills/pull-request/references/pull-request-workflow.md#L311-L325).

Hand the reviewer the card. Ask it to cite the source, predict the distinguishing result, and check the actual patch. A proposed choice can still need an owner; an old decision can still need a newer source.
