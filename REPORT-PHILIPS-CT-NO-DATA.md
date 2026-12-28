# Philips CT: why the 9 collected systems send no data

**For:** whoever owns data collection and the network path to sites: `hhm_data_acquisition`, the VPN appliance and its tunnels, `config.acquisition`, and the customer / Philips contacts at the sites.
**State:** 2026-12-22, read-only diagnosis. Nothing was changed: no DB write, no Redis, nothing under `/home/prod`, no change to any collector folder, no connection to any scanner.
**Evidence:** `~/philips_ct_evidence/pct_nodata/`. Its README maps every query and listing to its output and finding. IPs, hosts, users and passwords are masked or left out everywhere.

## Summary

- **Every one of the 9 CTs fails the same way.** The collector cannot open TCP port 22 (SFTP) to the console: 288 of 288 tries in the last 3 days, all "connect to host … port 22: Connection timed out".
- **The break is past our side.** Our collector code, config, cron and VPN tunnels all look fine:
  - the collector host sends traffic to these 9 by the same route as working systems;
  - the VPN appliance shows the 5 tunnels that carry CTs as enabled and connected, every day since 07-01, with no change around the stop dates;
  - the same VPN endpoints still deliver data from other equipment, and so do Holmes Regional and Palm Bay.
- **The parser is fine and has nothing to read.** PHILIPS_CT runs every 30 min with 0 errors. A missing file is skipped silently, by design.
- **"Stopped on 2026-11-02" is true of only 1 system.** Two stopped on 10-30. The other 6 have been dark since 2025-10 or 2026-03, and nobody noticed. The "network work" in plan §8.1 was never done.

| Group | Systems | Since (last good grab, UTC) | What the evidence shows | Fix | Who |
|---|---|---|---|---|---|
| **A. One console dark; the rest of its subnet works** | SME20598 (Holmes Regional), SME20611 (Palm Bay) | 2026-11-02 15:30; 2026-03-08 21:00 | Philips CV/IR systems in the **same /24** still connect. So the site route works and the problem is the console itself or a rule for its address. SME20611 answered "Connection refused" 3 times in Jul–Aug: something at that address was up, but nothing listened on port 22 | Site IT: is the console on, and is it still at the configured address? Philips field service: is the console's SSH service (Cygwin OpenSSH) running, and does its Windows firewall allow inbound port 22 from Avante? If the address changed, the collection engineer updates `config.acquisition.host_ip` | Site IT + Philips field service; collection engineer for config |
| **B. A whole subnet dark at one site** | SME20602, SME20605 (Holmes Regional) | 2026-03-17 14:30; 2026-03-19 15:00 | Their /24 holds only these 2 CTs, and both stopped within 2 days. Other Holmes equipment in other subnets connects (a GE CT and Philips CV/IR) | Site network: check the route and firewall rule from the Avante path to this subnet, then check the consoles as in A | Site network (customer IT) + network owner |
| **C. Memorial clinics: site or console, can't tell which from here** | SME18530 (Diamondhead), SME18535 (Physician Clinics), SME18534 (Biloxi imaging) | 2026-03-05 15:00; 2026-10-30 20:10; 2026-10-30 21:00 | Each CT has its own /32 tunnel on one VPN endpoint. All 3 tunnels are connected, and the same endpoint still serves 2 other Memorial sites, Gulfport and Stone County (a GE CT, a GE PET/CT and Philips CV). Each clinic has no other collected device, so the clinic network and the console can't be told apart. **SME18534 and SME18535 were lost on the same Friday afternoon** (10-30, ~15:15–15:30 local for SME18535; SME18534 was last seen at its normal end of day and never came back). That points to one change on the Memorial side that day | Ask Memorial IT what changed on Fri 2026-10-30 around 15:00 CT (firewall policy for the Avante VPN, the clinic networks). Then the console checks as in A. SME18530 has been dark since 03-05 | Network owner (customer IT contact) + Philips field service |
| **D. Whole site dark for over a year** | SME18976, SME18980 (Providence Medford) | 2025-10-31 23:00; 2025-10-27 20:30 | Everything we collect at this site is dark, including the Philips CV/IR SME18979 (no file since 2025-03-10). The tunnels are connected, and the same VPN endpoint serves another Providence site (St Mary, CA) fine. Once each: "No route to host" (SME18976, 08-11) and "Connection refused" (SME18980, 07-22). The appliance's tunnel notes say "Upgraded SW, per <person> 2026-05-19" | **First ask whether Providence Medford is still under contract.** If yes: ask the site for the consoles' current addresses after the software upgrade, update the tunnels and `config.acquisition`, then do the console checks as in A | Account owner first; then network owner, site IT, Philips field service |
| **Total** | **9** | | | | |

**Top fixes, by value:**

1. **SME20598** (group A): the newest outage, 7 weeks old, with a working peer in the same subnet. One call to Holmes IT or Philips field service.
2. **SME18534 + SME18535** (group C): one question to Memorial IT about Fri 10-30 may bring back both.
3. **SME20602 + SME20605** (group B): one subnet rule at Holmes.
4. **SME20611, SME18530:** dark for 9 months; confirm they are still wanted, then do as in A.
5. **Providence Medford** (group D): contract question first.
6. **Alert on this** (§4.1). Six CTs were dark for 9–14 months without anyone noticing.

## 1. What every cycle shows

The collector job `philips_ct` runs at :00 and :30. It selects the 9 systems with `process_log = true` and runs `read/sh/Philips/phil_ct_data_grab_1.sh` for each one: lftp over SFTP to port 22, 20 s network timeout, 2 retries. On failure the system goes to the `ip` queue, which retries the grab once. Each CT therefore logs 96 tries a day.

| Check | Result | Evidence |
|---|---|---|
| What the grab reports, last 3 days | 9 × 288 tries, all lftp's own message: "connect to host <ip> port 22: Connection timed out". These are real TCP timeouts. The script's canned "Connection timed out" line comes after them | out/01 |
| Since when, per system | Run logs go back to 2026-07-01. In that whole window, 6 systems **never** connected once. SME18534 / SME18535 last connected 10-30, SME20598 on 11-02 | out/02, out/04 |
| What the collector last wrote | Each folder still holds the `Logger.mdb` and `.output` files of the last good grab. There is no `.csv` and no `Data_Logger.ls` anywhere, so the PCT-C collector (deployed 2026-11-20) has never had a successful grab. `.grab.lock` is touched every run | out/05 |
| Connection-status table | `alert.offline_hhm_conn` flags all 9 "Connection timed out" from exactly those stop times | out/23 |
| Did anything change on our side? | **No collector commit** between 2026-10-15 and 2026-11-09. **Cron line unchanged** (`00,30`) in the 2025-05, 2026-11-10 and 2026-11-19 crontab backups. **Config:** no `config.acquisition` row of the 9 edited after 2026-03-06 | git log, crontab backups, out/07 |
| Route on the collector host | All 9 CTs and all their site peers, working ones included, leave by the same interface and gateway (a local route lookup; no packets sent) | out/10 |
| VPN tunnels | The 3 Memorial CTs and the 2 Providence CTs each have their own /32 tunnel. In the appliance status logged every day, all 5 were enabled, active and connected **every day from 07-01 to 12-21**: same description, and the remote subnet always equals the configured host address. Holmes and Palm Bay CTs have no tunnel entry. They are reached by a different path, the same one their working peers use | out/09, out/20, out/21 |
| Parser | `hhm_rpp_philips` PHILIPS_CT: 144 runs in 3 days, 26 systems each, 0 WARN/ERROR. A missing `.csv` is skipped silently (`jobs/Philips/CT/run.js:144`) | out/22 |

**What "connected" doesn't prove.** A /32 IPsec tunnel stays up whether or not anything at that address answers. A connected tunnel only shows that the path *up to the customer's VPN gateway* works. Past that gateway, our packets to port 22 get no answer.

**What the three error kinds mean** (from the collector host's point of view):
- **timed out:** nothing answered. The cause can be a firewall that silently drops, a dead route, or an address where no device is answering.
- **refused:** something at the address answered, but nothing was listening on port 22 (or a firewall rejected the connection).
- **no route to host:** a router on the far side reported that no device answers at that address.

## 2. Per system

"Peers" are other collected systems at the same site. "Same /24" means the peer's address is in the CT's /24.

### Group A: one console dark, its subnet works (2)

| System | Site | Model | Last good grab (UTC) | Since then | Peers |
|---|---|---|---|---|---|
| SME20598 | Holmes Regional (FL) | Brilliance 64 | 2026-11-02 15:30 (≈10:30 local, Monday). Timeouts from the 16:00 run on | timeout every try | Same /24: Philips CV/IR SME20600 and SME20603 connect on part of the runs, files from 12-21. A GE CT at the site connects (log pulled today) |
| SME20611 | Palm Bay (FL) | Ingenuity Core 128 | 2026-03-08 21:00 | timeout, except "Connection refused" on 07-16, 08-02, 08-16 | Same /24: Philips CV/IR SME20612 connects, files from today |

### Group B: a whole subnet dark (2)

| System | Site | Model | Last good grab (UTC) | Since then | Peers |
|---|---|---|---|---|---|
| SME20602 | Holmes Regional (FL) | Ingenuity Core 128 | 2026-03-17 14:30 | timeout every try | Same /24: only SME20605 (also dark). Other subnets at the site work (see A) |
| SME20605 | Holmes Regional (FL) | Brilliance 64 | 2026-03-19 15:00 | timeout every try | as SME20602 |

Both `config.acquisition` rows (and SME20598's) were edited on 2026-03-05 at 15:08–15:09 UTC. Both CTs kept working for 12 and 14 days after that, so the edit is not the cause.

### Group C: Memorial clinics (3)

| System | Site | Model | Last good grab (UTC) | Since then | Notes |
|---|---|---|---|---|---|
| SME18530 | Memorial Physician Clinics Diamondhead (MS) | Ingenuity 128 | 2026-03-05 15:00 | timeout every try | Own /32 tunnel, connected |
| SME18535 | Memorial Physician Clinics (MS) | Ingenuity 128 | 2026-10-30 20:12 ok, 20:30 timeout (≈15:12–15:30 local, Friday) | timeout every try | Was reachable around the clock before. Own /32 tunnel, connected |
| SME18534 | Memorial Diagnostic Imaging Center, Biloxi (MS) | Brilliance 64 | 2026-10-30 21:00 (Friday) | never back. Normally it would answer again Monday 11-02 morning | **A weekday-daytime console:** reachable on 84 of 94 weekdays and 2 of 38 weekend days from 07-01 to 11-09, about 07:30–16:00 local. So "lost" is somewhere between Fri 16:00 and Mon morning |

The same VPN endpoint carries 2 other Memorial sites, Gulfport and Stone County. Their GE CT, GE PET/CT and 2 of 3 Philips CV still deliver (files 12-18 to 12-22). The endpoint is fine.

### Group D: Providence Medford (2)

| System | Site | Model | Last good grab (UTC) | Since then | Notes |
|---|---|---|---|---|---|
| SME18980 | Providence Medford Medical Center (OR) | Brilliance iCT | 2025-10-27 20:30 | timeout; "Connection refused" on 2026-07-22 | Own /32 tunnel, connected |
| SME18976 | same | Brilliance 16 | 2025-10-31 23:00 | timeout; "No route to host" on 2026-08-11 | Own /32 tunnel, connected. Tunnel note: "Upgraded SW, per <person> 2026-05-19" |

The site's Philips CV/IR SME18979 (same /24, own tunnel, the same "Upgraded SW" note) has had no file since 2025-03-10 and fails every run. The appliance also has a tunnel labelled for **SME18978** with the same note, and one for **SME18977**. Neither id exists in `systems`.

## 3. What to ask, and who

| Owner | Ask | For |
|---|---|---|
| Account owner | Are Providence Medford (2 CTs + 1 CV) and SME18530 / SME20611 / SME20602 / SME20605 still under contract and meant to report? | D, then B and C |
| Network owner (Avante side), with the customer's IT | Memorial: what changed on Fri 2026-10-30 around 15:00 CT? Holmes: is the route / firewall rule to the SME20602 / SME20605 subnet still in place? Does any firewall between the customer's VPN gateway and the consoles drop port 22 from the Avante address? | C, B |
| Site IT / Philips field service | For each console: is it on, at the configured address? Is its SSH service running? Does its Windows firewall allow inbound port 22? Was it re-installed or upgraded (Providence notes say yes, 2026-05)? | A, B, C, D |
| Collection engineer | If an address changed: update `config.acquisition.host_ip`, the VPN appliance tunnel (/32 remote subnet) and `util.ip_sec`. Then watch the next grab: it should write `.csv` files and `Data_Logger.ls` | all |

**Optional test from the collector host** (user-run; the diagnosis didn't touch any scanner). It shows whether packets die at our gateway, inside the customer network, or at the console. Two working Philips CV/IR peers that also use SFTP on port 22 are included as controls: SME20600 (same /24 as SME20598) and SME20612 (same /24 as SME20611).

```
~/philips_ct_evidence/pct_nodata/scripts/user_tcp_probe.sh > ~/philips_ct_evidence/pct_nodata/out/30_user_tcp_probe.tsv; cat ~/philips_ct_evidence/pct_nodata/out/30_user_tcp_probe.tsv
```

Expected: 12 lines (header + 11 systems). The 9 CTs show `timeout` with `reached_destination` False. SME20600 and SME20612 show `open` (either may time out if it is off at that moment). A higher `last_answering_hop` for a CT than for the others means its packets got further into the site network.

## 4. Side findings

### 4.1 Nobody gets told

- The parser is silent when files are missing (by design, so as not to spam).
- The collector logs a WARN every 30 min, and `alert.offline_hhm_conn` holds the right state. Yet 6 of the 9 have been dark for 9–14 months, while `show_on_website = true` for all 9.
- **Suggestion:** a daily check that flags any system with `process_log = true` whose `offline_hhm_conn` row has been `successful_acquisition = false` for more than N days.
- **Owner:** the collection engineer, or the alerting owner.

### 4.2 Plan §8.1 needs correcting

- "All 9 CTs use the same VPN entry" came from `vpn IS NOT DISTINCT FROM`. `config.acquisition.vpn` is NULL for all 9, so it matched NULL with NULL. In fact the 9 use 2 VPN endpoints with one tunnel each (Memorial, Providence) or no tunnel entry (Holmes, Palm Bay).
- "Since about 2026-11-02" holds for SME20598 only.
- "Philips CV/IR at the same sites time out on every run" no longer holds for SME20596, SME20600, SME20603 and SME20612: they connect on part of the runs.

### 4.3 Tunnel resets are off

`jobs/tunnel_reset/index.js` has the `resetTunnels` call commented out (since about 2025-01). The `ip` job only re-runs the grab 5 s later. For these 9 a reset wouldn't help (the tunnels are up), but the job name suggests it does more than it does.

### 4.4 Security: device credentials visible in the process list

- The grab scripts take the device user and password as arguments and put them in the lftp `open sftp://user:pass@host` command line.
- While a grab runs, any local user on the collector host can read them with `ps`. This was seen once in passing for a GE CT grab. Nothing was copied.
- The run logs are fine: `util/redact.js` masks both (864 of 864 CT grab calls in one day show `***`). The host address is logged in clear.
- **Suggestion:** pass credentials through a protected file (lftp `-u` from a 0600 file, or a netrc), not through argv.

### 4.5 Partitions (fact only; owned by odd-jobs)

`log.philips_ct_eal_events` has partitions attached for 2026-11, 2026-12 and 2027-01. `log.philips_ct_events` is not partitioned.

## 5. What was not done

- No scanner, VPN appliance or site device was contacted. So within each group the cause (firewall, address change, console service) stays a hypothesis for the owner to confirm.
- There are no run logs before 2026-07-01, so the 6 early stops (2025-10, 2026-03) are dated only by the last good grab: folder files and `alert.offline_hhm_conn`.
- There is no record of who changed what on the customer side, or when.
