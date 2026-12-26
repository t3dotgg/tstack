# Fleet database storage overhaul

- **Source:** [22:55](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1375s)
- **Category:** Performance & optimization

## Prompt

```text
You have all of these database snapshots stored at [shared NAS or snapshot path]. You have compute available across [list of machines]. Manage threads so that no machine is overloaded and so they all have access to that data. Have them verify their findings against real snapshots and figure out how to shave down database storage by 80%.
```

## Notes

- Summarized by Theo from his T3 Code database overhaul rather than read verbatim.
- Giving agents isolated copies of real database snapshots across multiple machines lets them test migrations and measure storage savings without colliding.
- Replace the bracketed placeholders with your snapshot path and available host list.
