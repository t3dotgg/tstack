# Fleet database storage overhaul

Distribute real database snapshot analysis across multiple machines to find and verify major storage cuts. Source: [22:55](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1375s).

## Prompt

```text
Database snapshots are stored at <shared-snapshot-path>, and you have compute available across <machine-list>. Manage threads so no machine is overloaded and every thread can read isolated copies of the snapshots. Verify every finding against real data and figure out how to cut database storage by 80%.
```

## Notes

- Adapted from Theo's summary of his T3 Code database overhaul.
- Giving agents isolated copies of real snapshots on shared storage lets parallel threads test schema and compaction changes without colliding.
- Replace `<shared-snapshot-path>` and `<machine-list>` with your storage path and host list.
