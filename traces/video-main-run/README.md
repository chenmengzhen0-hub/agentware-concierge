# Demo video, Part 1: the unattended run

The real record of Part 1 of the demo video (https://youtu.be/b2c8uneMSEs), copied unchanged from `runs/` (cart IDs and checkout links were already redacted by the runner).

- Task: *"An everyday cotton T-shirt for me, no men's cuts, under £40."*, typed once, then nobody touched the keyboard until the handoff.
- Live model `deepseek-flash` on two real UK Shopify stores (TALA, AYBL) through Shop MCP. Anonymous, unpaid cart.
- Steps 1–11: search both shops → inspect and photo-check candidates → compare → `add_cart` (TALA Elevated T-Shirt, Stripe, size S, £32) → `verify_cart` → `prepare_checkout`. Estimated model cost: $0.0046.
- Steps 12–13 came after the video: the test cart was emptied (`remove_cart`) and read back, as we do after every real-store test.

**About the preferences in `state.json`:** the saved preferences (fabric, colours, body notes, sizes) are an invented test persona, not a real person's data.

The kill-switch run shown in Part 2 (and on the Audit page in Part 3) is in `../video-kill-switch-run/`: emergency stop mid-run, "1 request may still be billed", Unlock, then a verified handoff. That run also ends with the cart emptied after the video.
