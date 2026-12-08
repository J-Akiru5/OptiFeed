# Feed price and AI cost answers

The operator sets the feed price in **Settings → Pond → Feed Price (PHP/kg)**.
The value is stored in the pond profile (`notificationPrefs.profile.feedPricePerKg`)
and is used in two places:

1. **Settings cost preview** — the derived panel shows:
   - daily feed cost = daily feed grams ÷ 1,000 × price per kg
   - cost per meal = daily cost ÷ feeds per day
2. **Feeding Advisor card** — the current schedule and the recommendation show
   their cost, e.g. `₱20.95` for 355 g and `₱31.42 per feeding · ₱62.83 per day`
   for 532.5 g at ₱59/kg.
3. **AI answers** — the chat context carries the price, daily cost, per-meal
   cost, predicted-ration cost and the growth plan's remaining feed cost, so
   Pakoy can quote an exact cost instead of guessing.

## Formula

```
daily feed g = total biomass g × feeding rate %
daily cost   = (daily feed g / 1000) × feed price per kg
meal cost    = daily cost ÷ feeds per day
```

The growth plan's remaining feed cost is:

```
remaining feed kg × feed price per kg
```

## When no price is set

The cost preview shows `—`, and the AI is instructed to say the price is not set
and point the operator to **Settings → Pond → Feed Price**. The AI must never
invent a price.

## Code

- Input: `apps/web/components/PondSettingsForm.tsx`
- Validation/storage: `apps/web/lib/settings/pond-input.ts`,
  `apps/web/lib/pond-profile.ts`
- AI context: `apps/web/lib/chat/context.ts`
- AI prompt: `apps/web/lib/chat/prompt.ts`
- Growth plan cost: `apps/web/lib/growth-plan.ts`
