# How an excel.mjs job waits for a busy Excel

While Excel calculates a large workbook it turns calls away. The job registers a COM message filter, so a call that Excel turns away waits 200 ms and goes again, for up to `--calc-timeout`, and `busy_retries` counts those waits. Without the filter the job ends with `Call was rejected by callee` (`RPC_E_CALL_REJECTED`, 0x80010001), or a read comes back as `read_error: You cannot call a method on a null-valued expression`, because PowerShell hands back `$null`, with no error, for a property that a busy Excel refused.

A call whose wait runs out can still come back as `$null`, so a read checks the answers Excel always gives, such as the cell count, and reports `read_error: Excel gave no answer for …`. A refused error scan ends the job, and the one-line summary counts `read_errors`. The runs behind the filter and the check are in [incidents.md](incidents.md).
