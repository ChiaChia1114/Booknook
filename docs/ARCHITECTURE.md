# Athena-sky 系統架構

```
 無人機（LTE／伴隨電腦）       瀏覽器（React SPA）           客戶系統
        │ Athena Link WSS          │ HTTPS + Athena Live WSS     │ REST API / Live WSS / Webhooks
        ▼                          ▼                             ▼
 ┌──────────────────────────────────────────────────────────────────────────┐
 │ Fastify server (apps/server)                                             │
 │  ├─ routes/*        REST API v2（OpenAPI → /api/v2/schema, /api/v2/docs）  │
 │  ├─ realtime/hub    連線管理、遙測轉發、指令／ack、控制權、影像中繼、延遲量測 │
 │  ├─ realtime/swarm  群飛作業：同步起飛、航點屏障、共同返航                    │
 │  ├─ realtime/notifications  通知（持久化、即時推播、已讀游標）              │
 │  ├─ flights/        recorder（起降偵測、2 Hz 樣本）、ULog／CSV 解析、        │
 │  │                  AI 分析、航線偏差、合規檢查、匯出                         │
 │  ├─ airspace/       空域幾何、衝突檢查、授權、外部 UTM 機關、公開安全地圖、   │
 │  │                  即時 UTM 監控                                           │
 │  ├─ vision/         物件偵測（worker thread）、追蹤、地面定位、跟隨           │
 │  ├─ planning/       航點產生、飛行模擬、航線最佳化（worker thread）          │
 │  ├─ maintenance/    保養排程、到期計算、預測性維修、通知                      │
 │  ├─ reports/        合規與績效報表（JSON／CSV／HTML）                        │
 │  ├─ geo/            Terrarium DEM 地形（快取）、Open-Meteo 天氣             │
 │  ├─ integrations/   Webhook 派送（HMAC、重試）、日誌簿匯出                    │
 │  └─ demo/           示範資料與虛擬無人機（各自的 worker thread）             │
 │ SQLite（node:sqlite, WAL）＋ 檔案儲存（logs／firmware／payload）            │
 └──────────────────────────────────────────────────────────────────────────┘
```

## 套件

| 套件 | 職責 |
|---|---|
| `packages/shared` | 不依賴執行環境的 TypeScript：API DTO、Link／Live 協定與影像訊框編解碼、遙測檢核、測地與平面幾何（距離、方位、投影、點在多邊形內、形狀距離、緩衝區）、任務模型（驗證、統計、測繪產生器、QGC `.plan`／WPL 110 互轉）、角色權限矩陣 |
| `apps/server` | API、即時中樞、儲存、分析、整合 |
| `apps/web` | React 19 + Vite。地圖用 Leaflet，3D 用 CesiumJS（延遲載入），圖表用 uPlot 與自繪 SVG，圖示用 lucide-react；設計系統（CSS 變數、深色／淺色主題）在 `src/styles.css` |
| `apps/simulator` | 虛擬多旋翼（運動學、飛控模式、任務、返航到最近集結點、地理圍欄與電量失效保護、電池模型、馬達輸出、振動）、合成相機（光線投射地景＋HUD → JPEG）、機上 ULog 記錄器、Link 客戶端 |

## 資料模型（SQLite）

`users`、`sessions`、`password_resets`、`organisations`（settings JSON）、`memberships`（role、pilot_license）、`invitations`、`api_tokens`、`fleets`、`drones`（金鑰雜湊、韌體、最後位置）、`flights`（統計、健康分數、合規 JSON、航跡預覽；狀態 `in_progress`／`processing`（匯入中）／`completed`／`aborted`）、`flight_samples`、`flight_events`、`flight_files`、`flight_analyses`、`payload_records`、`payload_images`、`missions`（plan JSON、地形摘要）、`schedules`、`airspace_zones`、`authorizations`、`firmware_packages`、`firmware_updates`、`webhooks`、`webhook_deliveries`、`integrations`、`audit_log`、`outbox`、`swarm_operations`、`notifications`、`notification_reads`（每位使用者的已讀時間）、`maintenance_tasks`（週期、負責人、上次完成時的用量）、`maintenance_records`、`maintenance_alerts`（預測性維修通知去重）、`user_preferences`（例如 Dashboard 版面）。

資料庫遷移按版本依序執行（`db/schema.ts`）。

伺服器停止時（`main.ts`，SIGTERM／SIGINT）：進行中的請求照常回覆；`app.ts` 在 `preClose` 之後的回覆都帶 `Connection: close`——Fastify 開始關閉時只關掉閒置的連線，忙碌中的在回覆後還會依 keep-alive 留 72 秒、讓關閉一直等著；最多等 20 秒（`SHUTDOWN_GRACE_MS`），之後即結束行程。

## 工作輪流進行（`lib/turns.ts`）與長工作分段執行（`lib/slice.ts`）

伺服器只有一個主執行緒：一個請求的長時間同步計算——或許多請求排在一起——會擋住所有組織的即時遙測、影像與指令。所以雲端的工作輪流進行：每個 API 請求的處理（`preHandler` 等待輪次）、讀取 JSON 請求內容（最多 1 MiB）、長工作的每一段各佔事件迴圈的一輪（`setImmediate`），兩輪之間事件迴圈先處理即時連線的訊息；還有工作在等時，以事件迴圈的使用率（`performance.eventLoopUtilization`）計算，最多一半的時間在忙，其餘的時間休息（`setTimeout`），留給即時連線（超過一半的部分最多記一秒：輪次以外忙了很久之後，工作不會因此停很久）；有工作在等的「工作主人」輪流（成員 `user:…`、沒有登入的依位址 `ip:…`、雲端自己的背景工作，以及另外分開的空域資料讀取 `airspace` 與即時監控 `monitor`——它們不排在飛行後處理等背景工作後面；以 `AsyncLocalStorage` 隨請求傳遞；開始任務的空域檢查算在下指令的成員名下，但另外輪流（`cmd:…`，不排在他自己的 API 請求後面），群飛作業送出的也一樣），同一位主人同時最多 2 個長工作，其餘等前面的結束；成員（或位址）的請求最多 8 個在等、全部合計最多 256 個在等（`JobSlots`、`FairLock`），再多的立即拒絕（429／503）——等著的請求連同內容（最多 1 MiB）佔用的記憶體因此有上限（雲端自己的背景工作不受此限）。

長工作都寫成 generator（`Steps<T>`），每做一小段（例如 16 個航跡點、一頁 250 筆樣本、一批 500 筆寫入、幾千則 ULog 訊息）就 `yield`；`runSliced` 每約 4 毫秒等下一個輪次，`runAtOnce` 讓測試與小資料一次跑完。大的回覆（樣本、熱度圖、報表、長清單）也分段寫成 JSON（`lib/json-parts.ts`：一段最多 256 項或約 64 K 字元），不會一次序列化或接成一個字串，寫出時每約 256 KB 等一個輪次（讀得很快的用戶端也不會讓整個回覆在一輪內寫完）；任務、無人機與飛行授權的清單（`rowsInParts`）先依索引一次讀出排好順序的鍵（一條語句：清單就是要求當下的順序；`indexPages` 再一頁一頁交出），再一筆一筆讀取、邊讀邊寫，只讀仍符合所找條件的（組織、機隊、狀態……：rowid 可能被重用）——期間改名而換了位置的只列一次、在它原本的位置，刪除或不再符合條件的略過，新增的不列（之前依鍵一頁一頁往後找，改名而往前移的會被略過）。排序與篩選的欄位都在索引裡（遷移 21；無人機依名稱是遷移 26 的 `drones_org_name`），SQLite 不必讀過排在前面的長欄位（任務計畫、走廊、衝突清單）才拿得到它們。

長清單的總數與較深的頁面（`lib/keyset.ts`，遷移 29）：稽核紀錄與一個組織的飛行授權有多少筆，記在 `list_counts`（組織、清單——`audit` 或 `auth:<狀態>`——與筆數），由觸發器在新增、刪除與狀態或組織改變時更新（遷移時一次算好既有的），請求時只讀一兩筆。清單的順序是建立時間由新到舊、同一時刻依 rowid 由大到小，正好是索引 `audit_org`（組織、時間）、`authorizations_org`（組織、時間）與 `authorizations_org_status_list`（組織、狀態、時間）的順序（rowid 是索引隱含的最後一欄，不必另外排序）；`skipSteps` 每一步以 `LIMIT 1 OFFSET 9999` 在索引上跳過 `SKIP_PER_STEP`（10,000）筆（只讀索引，約 1 ms）、記下最後一筆的時間與 rowid，下一步從它之後（`col <= ? AND (col < ? OR rowid < ?)`）繼續，由 `runSliced` 分段執行；頁面再從找到的位置讀起，超過清單長度時是空的。生效中的授權（`active`）以 `authorizations_org_open`（組織、狀態、結束時間）找出——最多 `MAX_ORG_OPEN_AUTHORIZATIONS`（1000）個——在記憶體中排序。

隨時間成長、沒有自己上限的資料（遷移 30）：通知（UTM 警示保留兩年）的清單以 `INDEXED BY` 指定從 `idx_notifications_org`（組織、時間）讀，只看還在進行的從部分索引 `notifications_unresolved`（組織、時間，`resolved_at IS NULL`）讀，`before` 只在有給時才加進條件（之前寫成 `(? IS NULL OR created_at < ?)` 的單一查詢無法用索引找起點），連同 `beforeId` 時以 `created_at <= ? AND (created_at < ? OR id < ?)` 接在上一頁最後一則之後——清單依「時間、編號」由新到舊，同一毫秒的通知（同一次監控的警示）之前只以 `created_at < ?` 接續，下一頁會略過它們；未讀數是 `COUNT(*) FROM (SELECT 1 … LIMIT 1000)`（`UNREAD_COUNTED`）。報表的 UTM 警示（`reports/report.ts` 的 `utmAlertSteps`）一次讀 1000 則：指定無人機時依 `notifications_drone`（無人機、時間），否則每個類別依 `notifications_org_category`（組織、類別、時間）；下一頁以 `created_at >= ? AND (created_at > ? OR rowid > ?)` 從上一頁最後一則接著讀（下限是上一頁最後的時間，不是期間的開始：否則每一頁都要從頭走過索引）。機隊在記憶體中以集合判斷；飛手以報表內各趟飛行的期間判斷（`duringFlights`：每台無人機的期間排序、重疊與包含的合併，再二分搜尋）。AI 偵測（`aiDetectionSteps`）每趟飛行依 `payload_records_flight`（飛行、時間）一次讀 100 筆，只取偵測的資料（`CASE WHEN kind = 'ai.detection' THEN data END`），接續方式相同。飛行的影像依 `payload_images_flight`（飛行、拍攝時間、上傳時間）的順序一次讀 500 張：先是沒有拍攝時間的（`captured_at IS NULL`，依 `(created_at, rowid) > (?, ?)` 接著讀），再來是有的（`(captured_at, created_at, rowid) > (?, ?, ?)`）——影像存入後不會再改，讀的途中順序不變；酬載紀錄依 `payload_records_flight` 的順序先一次讀出前 10,000 筆的 rowid（只讀索引），再一筆一筆讀出；飛行事件（`flights/flight-service.ts` 的 `eventPage`）依 `flight_events_flight`（飛行、時間；id 是 rowid）以 `(t, id) > (?, ?)` 一次讀 1,000 則——之前版本線上記錄的飛行沒有事件上限。清單由 `rowsInParts`（`lib/json-parts.ts`；CSV 不用逗號分隔）分段寫出，JSON 匯出在樣本之後同樣一頁一頁寫出事件，飛行分析只取它需要的（`analysis.ts` 的 `EventSummary`：斷線、錯誤與失效保護的次數，前三則錯誤與失效保護的訊息），日誌簿匯出帶前 10,000 則。線上飛行（`flights/recorder.ts`）的事件與酬載紀錄在記憶體中計數，到上限（各 10,000）後不再存並各存一則說明；事件連同伺服器自己的（起飛、斷線與恢復、重新啟動後接續）都經 `addEvent` 計數，上限內保留 3 則（`RESERVED_EVENTS`）給兩則說明與飛行結束——連線反覆中斷、恢復也不會超過；伺服器重新啟動後接續時，以 `COUNT(*) FROM (SELECT 1 … LIMIT 上限+1)` 數回已存的數量，說明是否已存以有沒有那一則判斷。排程清單（`routes/mission-routes.ts`）先以 `INDEXED BY schedules_org`（組織、計畫時間、id）或 `schedules_drone`（無人機、計畫時間、id、組織；遷移 33）讀出期間內最早 `limit` 筆（預設 1,000、最多 `MAX_LISTED_SCHEDULES` = 10,000）的 id（依 `planned_at, id`，一次讀 1,000 筆，只讀索引：每頁以 `(planned_at, id) > (?, ?)` 在索引裡直接找到上一頁最後一筆之後——計畫時間較晚，或同時而 id 較大——各頁在同一輪內接連讀完，順序是同一時刻的。之前依 `planned_at, rowid` 接續，SQLite 在索引裡只依計畫時間找起點，與上一頁最後一筆同時的排程每頁都再讀一次：4 萬筆同時的排程、`limit=10000` 時最長一次停約 19 ms，現在約 5–9 ms（第 54 輪審查）；更早之前一個陳述讀出 1 萬筆 id，約 9 ms），再一筆一筆讀出、由 `rowsInParts` 分段寫出（讀的途中被刪除或移出期間的略過）。韌體更新清單從 `firmware_updates_org`（組織、建立時間）或 `firmware_updates_drone_time`（無人機、建立時間）由新到舊讀最近 200 筆，不先排序全部——每次要求更新都多一筆（同一台待送的那筆改為取消），離線無人機的會一直增加。報表（`reports/report.ts`）的各段落一次走過 1,000 趟飛行，篩選飛手時他的飛行期間由 `FlownIntervals` 在讀飛行時依序合併（飛行依開始時間讀出，每趟只接在該無人機最後一段之後或併入），UTM 警示再以二分搜尋判斷是否在期間內——之前一步排序、合併全部期間並走過全部飛行，2 萬趟時約 13–18 ms。帳號的資料也有上限：`createSession`（`auth/auth.ts`）新增工作階段時，在同一個交易裡結束帳號過期的與超過最新 `MAX_USER_SESSIONS`（100）的工作階段，回傳它們讓呼叫者關閉即時連線；重設密碼的連結同時最多 `OPEN_RESETS_KEPT`（5）個（`password_resets_user` 索引），確認時在交易裡刪除該連結（刪不到就是已被用掉）再改密碼並刪除帳號其他的連結；API Token 每個帳號最多 `MAX_USER_TOKENS`（100，`api_tokens_user` 索引），Webhook 每個組織最多 `MAX_ORG_WEBHOOKS`（20，檢查網址的 DNS 之後再數一次）。遷移 30 也刪除過期的工作階段、每個帳號最新 100 個以外的，以及用過或過期的重設連結。

空域檢查（`airspace/volume.ts`、`geometry.ts` 的 `checkVolumeSteps`、`mission-check.ts`）：要檢查的航線或空間只投影一次，線段建立格狀索引；每個空域區與保留先以外框略過，再只計算附近的線段（距離在需要的範圍內時與 `shapeDistanceM` 逐段比對的結果相同），每約一千對線段 `yield` 一次。外框（shared 的 `bboxOf`、`zone-index.ts` 的 `shapeBox`、`auth-box.ts` 的 `authBox`）把形狀的經度依序展開，每一點取離前一點較短的方向（`unwrapLons`，與 `LocalProjection.toXYs` 相同——邊在它兩端之間較短的方向）：跨換日線的區域、保留、航線與飛行，外框就在換日線那裡（西緣在 -180° 到 180° 之間、東緣可超過 180°；寬到 360° 的是所有經度：`normalBox`），比較兩個外框時連同東移與西移 360° 的一起比（`boxesOverlap`）；多邊形的最後一點回到第一點也一樣（`bboxOf(points, true)`），邊繞著極點一圈的多邊形（`turnsRoundPole`）的外框延伸到那個極點、涵蓋所有經度。之前版本每一點取離第一點較短的方向，離第一點超過 180° 經度的走廊有幾段被放到地球的另一邊（第 56 輪審查）；遷移 34 重算這樣存下的授權外框（只有寬 180° 以上的可能不同）。飛行後合規找區域與保留時的飛行外框（`compliance.ts`、`flight-service.ts`）也依序展開——飛行在兩筆紀錄之間就是這樣飛的。飛行合規在兩筆紀錄之間補的點、即時監控在兩次位置之間內插的點與 3D 即時畫面的位置（`lerpLon`）也取較短的方向。之前版本的外框取經度的最小與最大值：跨換日線、角落離它超過 1° 的區域或保留，外框成了地球的另一邊，在它裡面的檢查、即時監控與合規都略過它（第 54 輪開發者自行發現）。授權的決定（申請、核准、外部機關的核准）以 `decisions`（`FairLock`：一次一個、工作主人輪流）包住「檢查＋寫入」，分段檢查也保持原子性。開始或繼續任務的檢查（`Hub.missionStartCheck`）是非同步的：檢查中送給同一台的指令排在它後面（最多 `START_WAITING_MAX` 8 個，再多的立即拒絕），只有讓它停下的指令立即送出並取消它，排在它後面的指令也一併不送（`startWaiting`：說明「… after goto was sent – goto not sent」），送出的順序不會顛倒。Hub 記下每台無人機已送出幾個讓它停下的指令（`stopsSentTo`，不因重新連線歸零；哪些算停下由 shared 的 `stopsDrone` 決定：`hold`、`land`、`rtl`、`mission_pause`，以及切換到 `STOP_MODES`——`HOLD`、`LOITER`、`RTL`、`LAND`——的 `set_mode`）：API 的指令在 `onRequest`（等輪次之前）記下這個數，`sendCommand` 的 `stopsWhenReceived` 發現之後又送出過停下的指令就不送（停下的指令照送）；群飛的動作也在收到時記下各成員的數（`SwarmService.action`）：之後被下令停下的成員，開始時整個拒絕，全部繼續時讓它離開作業。自動的動作同樣看這個數：跟隨（`vision-service.ts`）記下開始時的數——經 API 要求的（`vision-routes.ts`）是收到請求時（`onRequest`）的數，之後送出過停下的就不開始（409）——之後送出過停下的指令就結束；群飛成員記下作業自己最後一次停下它之後的數（`MemberRt.stops`），多出來的是成員下的，作業不再讓它移動（離開作業）；離開作業、還在空中的成員（`released`）記下離開時作業自己最後一次停下它之後的數：之後送出過停下的指令，作業就不再自動讓它通過同步點，直到它接受了停下（`Hub.stopUnanswered` 為否、回報的模式不是 MISSION）或成員送出的開始、繼續、切換到 MISSION 被接受（`commanded` 事件帶著送出時的數，`onCommanded`）；有未回覆的停下指令時也不繼續。成員降落時，飛完任務（通過最後一個同步點、到了最後一項）或由作業帶回（「Return all」「Land all」）的才算完成；在那之前自己降落的（故障保護、作業還沒判斷到的模式切換）是離開作業（`onTelemetry`）。組織的空域區（`OrgZoneProvider`）分段讀取一次後保留，變更時只更新那幾個區域；同一個組織的讀取與更新依序進行（`exclusive`；依 rowid 讀列時加上 `+org_id`），讀取途中被 `invalidate` 的就重讀（世代計數），所以變更不會遺失；同一個組織的新增、修改、刪除與匯入也依序進行（`routes/airspace-routes.ts` 的 `editZones`），數量上限在前一個存好之後才判斷，同時兩個匯入不會一起超過上限；所有組織合計保留 100 萬個點（最久沒用的先放掉）。檢查以 `zonesReady` 拿到區域後一直用那一份（等輪次時區域被放掉也不一次重讀）。即時監控（`UtmMonitor`）只用讀好的資料，授權與保留在背景分段重讀，變更後等重讀完成再檢查。某段時間內生效的授權（`airspace/in-effect.ts`；時間限在 0000–9999 年之間比較，`isoWithin`）：一個授權最長 7 天（`MAX_AUTH_SPAN_MS`），所以只在結束時間的索引裡找結束於〔開始, 結束＋7 天〕的（遷移 24 的 `authorizations_ending`：狀態、結束、開始、是否公開；一個組織的用 `authorizations_org_open`），一段 500 個一步，依（開始、結束、rowid）排序（`sortByCmpSteps`）後一筆一筆讀（`inEffectRow` 讀時再套用一次所找的條件——狀態、時段、組織與其他篩選，`+a.org_id`：rowid 可能被另一個組織的授權取得）；空域檢查與申請、即時監控與合規檢查都用它，之前結束的再多也不讀（公開安全地圖另有 R*Tree，見下）。飛行授權：一個組織申請中或生效中的最多 1000 個、空間合計 200,000 個點（遷移 22 的 `points` 欄與 `authorizations_org_open` 索引：只讀索引就算得出來）。飛行後的合規檢查（`flights/compliance.ts`）以授權外框所在的格子（0.01°）建立索引，太大（超過 64 格）或跨換日線的另列；一個點對照的授權超過 256 個時分段，一段最多對照 `WORK_PER_STEP + MANY_AT_ONCE`（2304）個；它的輸入（`flight-service.ts` 的 `complianceInputSteps`）依視窗索引一頁一頁取得鍵、一筆一筆讀取，其他業者的保留只留下飛行附近的。清單（`rowsInParts`）一輪不開始預計會超過 4 ms 才做完的那一筆（依最近幾筆花的時間）：很大的一筆自成一輪；一段寫到約 64 K 字元就結束。任務清單（`routes/mission-routes.ts` 的 `listedMission`）直接寫出存好的計畫文字，不讀成物件再寫一次，而且一段一段讀出、寫出（`substr`，每段最多 `ROW_PIECE_CHARS` 32 K 字元：`rowsInParts` 照順序寫出一筆的各段，不接成一個長字串——超過約 128 KB 的字串是 V8 的大型物件，只在完整的垃圾回收時釋放；由 JS 字串切段時用 `piecesOf`，不切在代理對的兩半之間）；統計（航點數、距離、時間）存在 `mission_stats`（遷移 25），第一次列出時算好，計畫改了由觸發器刪除、下次再算。

公開安全地圖（`airspace/public-map.ts`，不需登入）：每個核准的公開保留在 R*Tree `public_reservations`（遷移 28）裡有一筆——空間的外框（`airspace/auth-box.ts` 的 `authBox`：圓柱的中心或走廊的線再向外加上半徑或半寬，緯度每度以 110 km、經度每度以 111 km 乘上外框最靠近極點處的 cos 計算，所以只會比空間大；走廊的點與檢查一樣從第一點起依較短的方向展開（`unwrapLons`），所以跨換日線的空間外框就在那裡：西邊在 -180° 到 180° 之間，東邊可以超過 180°（經度 179.8° 到 -179.8° 的走廊是 179.8° 到 180.2°）；太靠近極點或繞地球一圈時才取整個經度範圍）與時段（自 1970 年起的小時），另帶不做索引的開始、結束、點數與空間 JSON 的長度；觸發器在授權新增、改變（狀態、公開、組織、編號、空間、高度、時段、外框）與刪除時更新它（組織連同授權刪除時也會觸發），並把 `change_counters` 的計數加一（組織改名也加一）。一次回應以時段（小時的範圍再寬 0.01 小時：R*Tree 存的是向外取整的 32 位元浮點數；之後再以存下的開始、結束確認）與區域（`bbox`；跨換日線時分成兩個經度範圍，每個範圍連同東移 360° 的一起找，到達 180° 的再連同西移 360° 的——外框的東邊可以超過 180°，西邊可以是 -180°：`boxLonRanges`）在 R*Tree 裡找出最多 501 個（多一個表示還有），依找到的順序取到 500 個、合計 50,000 個點或 4,000,000 字元為止（再多的：`truncated`），依開始、結束、編號排序後一筆一筆讀取——只讀仍是核准、公開、在時段與區域內的（期間被取消、改為不公開或改了時段與空間的不寫；rowid 可能被另一筆取得）——空間照存的 JSON 文字寫出（以 `json_valid` 確認；不是的照 DTO 讀出的預設寫，`publicReservationJson`），一段最多約 64 K 字元、長的走廊一段一段寫（`piecesOf`），一筆一步（`runSliced`）。做好的回覆依計數、時段與區域保留（最多 32 個、合計 16 MB，最久沒用的先放掉；超過 4 MB 的不保留），計數改變時全部作廢；同時送來的相同問題等同一個做好。之前版本存下的授權在遷移 28 時補上外框（申請中或生效中的，依 rowid 一批 1000 筆）；讀不出空間的，外框是空的，R*Tree 的那一筆涵蓋整個世界、找到後的確認也不把它篩掉——寧可多列，不會漏掉。之前版本的外框取空間各點經度照原樣的最小與最大值：經度 179.8° 到 -179.8° 的走廊存成 -179.8° 到 179.8°，是地球的另一邊（第 54 輪審查：斐濟附近的走廊在它所在的區域找不到，卻出現在 0° 到 10° 的回應裡）；只有加上半徑超過 ±180° 的才存成整個經度範圍（第 53 輪審查：出現在每個同緯度帶區域的回應裡）。遷移 31 只重算了存成整個經度範圍的；遷移 32 重算所有申請中或生效中、外框寬 180° 以上的（存錯的外框都至少這麼寬——各點經度相距超過 180° 的取了最小與最大值，或取了整個範圍；這麼寬但沒存錯的，重算後不變），觸發器隨之更新 R*Tree（依 rowid 一批 1000 筆；靠近極點或繞一圈的維持整個範圍）。網頁的地圖（`MapView`）畫區域、走廊、航線與保留時，點同樣依第一點展開，靠近換日線（超過 ±150°）的再畫一份移動 360° 的，圓與標記也是（`lib/map-area.ts` 的 `worldCopies`、`lonCopies`），換日線兩側都看得到，不會沿著另一邊繞地球一圈；地圖依展開的點對焦（`Airspace.tsx` 的 `flatPoints`），兩側都有、都靠近換日線的地方跨過換日線對焦（`fitAcross`），點選地圖得到的經度換回 -180° 到 180°（`latlng.wrap()`）。

機隊規模的分析（`flights/activity.ts`）：儀表板與無人機、飛手統計把期間內的飛行依 `(started_at, rowid)` 一頁一頁讀過一次（`started_at >= ? AND (started_at > ? OR rowid > ?)`：開始時間做索引範圍、同一時刻以 rowid 區分），同時加總總數、每日、各無人機與各飛手（`Sum` 與 SQLite 的 `SUM` 相同的 Kahan–Babuška–Neumaier 加法，名稱依 UTF-8 位元組排序，與 SQL 的結果相同）。遷移 23：飛行的 `compliant` 欄由觸發器從合規檢查的結果保持，`flights_org_list`（組織、開始時間、無人機、飛手、狀態、是否合規、起點、編號）讓飛行紀錄與地點的計數與分頁只讀索引，`flights_drone_usage` 讓各機的時數、距離、健康與電池只讀索引，`drones_fleet` 給機隊的無人機數。遷移 26 把 `flights_drone_usage`（無人機、開始時間與這些欄位）換成 `flights_drone_history`（無人機、開始時間、編號與這些欄位）：一台無人機的飛行有了全序，`flights/drone-totals.ts` 的 `droneFlightPages` 依 `(started_at, id) > (?, ?)` 一頁 `DRONE_FLIGHTS_PAGE`（1000）趟讀、一頁一輪（同一時刻開始的再多也接得上；查詢計畫 `SEARCH flights USING COVERING INDEX flights_drone_history (drone_id=? AND (started_at,id)>(?,?))`）。無人機頁面與清單的總計（`droneTotalsSteps`），維修的使用量、趨勢與逾期（`usageSteps`、`seriesSteps`、`OverdueLookup`）都由它讀，加總用 `Sum`（與 SQLite 的 `SUM`、`AVG` 依同樣順序時逐位元組相同）：不論一台飛了多少趟，一步只讀一頁（之前一條查詢讀過它的每一趟，6 萬趟時一次約 80–106 ms）。保養工作的最後一次完成依完成時間、同時的依寫入順序（`done_at DESC, rowid DESC`），`OverdueLookup` 與 `overdueAt` 一致。報表先在索引裡計數（超過 `REPORT_MAX_FLIGHTS` 20,000 趟以 400 拒絕；報表頁先問 `/reports/flights/count`，超過時不要求報表、說明原因並停用匯出），再依開始時間一段一段讀；保養逾期由 `OverdueLookup` 依各機的保養工作、完成紀錄與飛行時數前綴和查出（與逐趟的 `overdueAt` 相同）。維修總覽、每小時與飛行後的檢查（`checkSteps`，雲端自己的工作）一台無人機一台無人機分段（全部的檢查依 rowid 一頁 500 個保養工作、500 台無人機地讀，一台的檢查只讀它自己的；機隊總時數逐台在各機飛行的索引裡加總）。趨勢、熱度圖、報表、儀表板最近的飛行與警示依開始時間一段一段讀（`flightsInWindows`：每段約 400 趟、趨勢 250 趟），篩選只留下少數的（一台無人機、一位飛手、沒有飛的機隊）也不會在一步裡看過整個期間；趨勢的中位數與 MAD 分段排序（`sortSteps`）。機隊地圖以 `pacer()` 分段，只讀清單需要的欄位，下一個任務的計畫（航線與地形）每個任務只讀一次。

計數與深頁（`flights/windows.ts`）：飛行紀錄、地點與報表要數完期間內的每一趟、跳過前面幾萬趟才到所要的頁；在一條 SQL 裡做，時間隨紀錄增加（10 萬趟約 20–35 ms）。`startWindows` 把期間依開始時間切成段：每段從第 4000 趟最新的開始時間（只讀 `flights_org_started` 索引的開始時間）到上一段為止，同一時刻開始的飛行都在同一段，所以每段在清單裡是連續的一塊；`periodPageSteps` 一段一步，在 `flights_org_list` 裡加總計數（總數、合規、不合規、未檢查），頁還沒滿時從該段取出所要的 rowid（`LIMIT`／`OFFSET` 只在段內），再由 `flightsByRowid` 一次 200 趟讀出整筆——只讀仍符合所找條件的（同一個組織、期間與呼叫者的篩選條件 `lookup`：rowid 在飛行刪除後可能被另一趟飛行重用，不論是不是同一個組織；`FROM flights f NOT INDEXED` 讓 SQLite 照 rowid 取列，不改走條件的索引）。無人機清單依機隊列出時，讀回每一列也再確認組織與機隊。結果與單一查詢相同（測試以 1 到 4000 趟的段、同一時刻開始的大量飛行與各種邊界比對）。

刪除（`db/batches.ts`、`flights/cleanup.ts`）：一條刪除（或清除參照）上萬列的語句會一直佔著事件迴圈（每趟飛行連同參照它的約 25 µs：歷史很長的無人機要一秒以上）。所以刪除無人機或組織時，飛行一批 100 趟（`FLIGHT_BATCH`：先刪這批的樣本、事件與酬載紀錄，再刪飛行，最後刪它們的檔案），其他資料一批 200 列（`deleteInBatches`、`clearInBatches`），每批一條語句、批與批之間讓出輪次（`pacer`；一批約 1–5 ms，偶爾一條語句要等磁碟寫入——那時它本身幾乎不用 CPU——而停到約 20–70 ms）；每批經索引找出自己的列——遷移 26 為有 `ON DELETE` 動作的外鍵欄位加上索引（`flights_mission`、`notifications_drone`、`authorizations_drone`、`authorizations_mission`、`schedules_mission`、`schedules_flight`、`maintenance_records_task`、`firmware_updates_package`、`swarm_operations_mission`、`drone_missions_mission`，以及組織的 `*_org`），刪除與清除時 SQLite 不必讀過整張表；`flights_live_drone`、`flights_live_org` 讓「是否有飛行還在記錄中」不必讀過全部飛行。刪除前 `Hub.retire` 關閉那台無人機（或組織全部無人機）的連線（4410），刪除期間拒絕它們的新連線，刪完或失敗時 `release`；同時的第二個刪除以 409 拒絕（`drone_being_deleted`、`organisation_being_deleted`）。刪除期間也以同樣的 409 拒絕為那台無人機（組織刪除時為這個組織）新增的東西（`refuseWhileDeleted`，依 `Hub.beingDeleted`）：空域授權的申請在檢查前、以及寫入的交易裡各確認一次（檢查分段進行、會讓出輪次，期間可能開始刪除；期間被刪除的無人機或任務以 404 拒絕）——否則刪除到最後才因新的申請中授權以 `drone_has_authorizations` 失敗，飛行卻已經刪除了；日誌（成員上傳與無人機同步）在讀取前、讀完後與建立飛行的交易裡各確認一次——否則刪除的最後一條語句（刪除無人機或組織那一列）要一次連帶刪除新飛行已寫入的全部樣本；酬載影像在讀取前確認，每張寫入前也確認飛行還在（期間被刪除的以 409 回覆，其餘的檔案刪除，不再是 500 並留下檔案）。無人機的通知清除參照；有申請中或生效中（還沒結束）的授權時不能刪除（409 `drone_has_authorizations`，取消要經過外部機關），已結束的保留，由觸發器 `drones_authorizations_kept` 標記 `drone_deleted`（不論無人機是怎麼刪除的——連同組織也一樣）：讀出時是 `droneDeleted`，空域檢查、即時監控與合規檢查不會把它當成整個組織的授權。組織的資料依 `ORG_TABLES_IN_BATCHES` 的順序一批一批刪除（參照別的先刪），刪完後空域與 UTM 的快取忘掉這個組織（`invalidate`）。保存期限到了的通知與 webhook 送出紀錄也一樣：依類別（`notifications_category`）與事件（`webhook_deliveries_event`）的索引，一類一類、由舊到新一批一批刪除。

日期（`lib/util.ts` 的 `isoInstant`、`parseDate`）：JSON Schema 的 `date-time` 格式接受 `+08`、`+0800` 這類時區與閏秒 `23:59:60`，V8 的 `Date.parse` 卻無法解讀，又把 2026-02-30 當成 3 月 2 日、把沒有時區的時間當成伺服器所在時區的時間。所以每個日期參數與欄位——期間（`resolveRange`）、通知的 `before` 與已讀的 `until`、保養紀錄的完成時間、排程的時間、空域檢查的時段、空域區的生效時段、GeoJSON 的 `activeFrom`／`activeTo`、酬載影像的拍攝時間（EXIF 的時間連同檔案寫的時區 `OffsetTimeOriginal`——沒寫的當成 UTC——或 `capturedAt` 欄位）與相機時鐘的偏差 `timeOffsetS`、上傳的 CSV 日誌的時間——都先確認是日期，或寫到秒、帶時區的日期與時間（與 JSON Schema 的 `date-time` 相同：`2026-03-01T10:00Z` 不算），而且實際存在（月份的天數、時 0–23、分與秒 0–59、時區最多 ±14:59；年份照寫的，0–99 年不當成 1900 年代），換算成 UTC 也要在 0000 到 9999 年之間（`9999-12-31T23:00:00-14:00` 已是 10000 年：`toISOString()` 會寫成 `+010000-…`，依文字比較時排在所有時間之前），不是的以 400 拒絕並寫出原因（GeoJSON 匯入時略過那個欄位並說明），是的換算成 UTC 的 `toISOString()` 再儲存與比較；拒絕的影像上傳不留下任何檔案或紀錄。CSV 日誌的時間（`flights/ingest.ts` 的 `parseCsvTime`）沒有時區時，只有欄名寫明 UTC 的（例如 `datetime(utc)`、`Time (UTC)`、`time_utc`）當成 UTC，其他的拒絕；數字的時間（epoch）也要在 0000 到 9999 年之間。任何格式的日誌（ULog、CSV、JSON）放上時間軸後（`normalizeLogSteps`），每個樣本都要在這範圍內，否則整個日誌以 400 拒絕（時鐘從沒設定過，或單位與日誌寫的不同）；範圍外的日誌訊息略過，並以一則警告寫出略過幾則（`log_event_times`）。之前版本照寫的存下的空域區時段，遷移 27 換算成 UTC 的 `toISOString()`（閏秒是 23:59:59 的下一秒）；讀不出時間的那一端拿掉、在區域的備註寫明——區域不再受那一端限制，而不是永遠不生效。通知的已讀時間只往前、不超過現在（`markRead`）；之前版本存下的、超過現在的已讀時間，遷移 26 改為升級的時間，之後的通知是未讀。

即時狀態（`realtime/hub.ts`）：伺服器依組織記住已連線的無人機（`orgDrones`），線上清單、儀表板的線上無人機與 UTM 監控每筆遙測的間隔檢查（`connectedDrones`）只看它們，不讀資料庫（已刪除、連線還在關閉中的無人機不算）；列出全部無人機（即時快照）一次讀出組織的無人機。

資料庫的檢查點（`db/database.ts`）：伺服器的連線不做檢查點（`wal_autocheckpoint = 0`），另一個執行緒以自己的連線每 0.5 秒做一次 PASSIVE 檢查點；那個執行緒停止時，伺服器的連線恢復 SQLite 自己的檢查點。啟動時先載入時區資料（第一次依時區格式化日期約 14 ms），不在第一個請求時。

任務規劃的計算（`planning/tasks.ts`：產生航點、飛行模擬與機型比較、航線最佳化、地形跟隨、群飛各機任務的規劃、任務檔、空域 GeoJSON 與外部空域來源的讀取）是純函式，結果以 JSON 文字交回，在另一個執行緒進行（`planning/planner.ts`、`planning-worker`）：一次一個、工作主人輪流，每位同時最多 2 個在等或在算（多的 429），單次超過 20 秒就停止並重新啟動執行緒（503）；地形與天氣在主執行緒非同步取得後才交給它。

用在：

* 日誌解析（`flights/ingest.ts`、`flights/ulog.ts`）：CSV 與 JSON 每次解碼約 1 MB 的文字，不會變成一個巨大的字串；ULog 的欄位值分塊收集，不會因為陣列擴充而整段複製。
* 匯入（`flights/import.ts`）：先建立 `processing` 狀態的飛行與檔案（同時確認同一檔案沒有剛被匯入），樣本與事件分批寫入後才改為 `completed`；伺服器重新啟動時移除未完成的匯入。
* 飛行後處理（`flights/finalize.ts`）：樣本以 `(t, rowid)` keyset 分頁讀取一次，分析、航線偏差（`packages/shared/src/deviation.ts` 的 `routeDeviationSteps`）與合規檢查（以時間切段）共用。
* 樣本讀取、匯出（逐頁串流）、熱度圖、航跡預覽、ULog 欄位瀏覽（`flights/ulog-cache.ts`，結果保留 10 分鐘），以及刪除飛行、無人機或組織時分批刪除樣本（`flights/cleanup.ts`）。

## 空域索引（`airspace/zone-index.ts`）

每個空域區只準備一次外框、生效時段與距離函式（以區域物件為鍵的 WeakMap，區域清單更新後自然換新）；任務檢查、空域檢查、即時監控與合規檢查先以外框略過遠處的區域。組織自己的區域讀取後保留（所有組織合計 100 萬個點，最久沒用的先放掉），新增、匯入、修改或刪除時只更新那幾個區域（`airspace/providers.ts`，見上）。

## 外部飛行授權機關（`airspace/authority.ts`）

設定 `ATHENA_UTM_AUTHORITY_URL` 時，通過本地檢查的授權申請以 `pending` 儲存後送到外部機關（[UTM_AUTHORITY.md](UTM_AUTHORITY.md)）。機關以網址識別（`authority_id`），顯示名稱可以改。每筆申請記下與機關往來的狀態（`authority_state`：`submitting` → `submitted` → `cancelling` → `closed`）與是否已送出過（`authority_sent`）。`AuthorityService` 立即送出一次，之後每隔 `ATHENA_UTM_AUTHORITY_POLL_S` 秒追蹤所有未結束的往來：依建立時間逐頁讀取（每頁 200 筆、同時 8 個呼叫，直到讀完），重送沒送到的、查詢未決定與已核准的（核准、駁回、撤銷）、撤回已取消的。送出以申請編號為冪等鍵；答覆遺失後取消的申請，依申請編號查出機關的計畫撤回。同一筆申請同時只有一個呼叫；機關的決定在交易內套用，核准前再檢查一次空域是否已被保留。狀態改變時發出 webhook、通知並寫稽核紀錄。伺服器關閉時等進行中的呼叫結束後才關資料庫。

## 即時資料流

1. 無人機連線、驗證，送出 `hello`。Hub 廣播 `status` 並觸發 `drone.online`。
2. 每則 `telemetry` 會：
   * 先檢核數值範圍；
   * 轉送給有訂閱的觀看者（附上換算成雲端時鐘的拍攝時間 `at`），連線壅塞時只保留每台無人機最新的一筆，等觀看者跟上再送；
   * 交給 FlightRecorder（偵測起飛／落地，每秒批次寫入樣本與事件）；
   * 每 10 秒更新一次最後位置；
   * 每秒觸發一次 `telemetry` Webhook。
3. 指令：觀看者 → Hub（檢查角色、控制權、參數）→ 無人機 → ack → 廣播。每個指令都寫入稽核紀錄。
4. 影像：只在有觀看者時要求串流。回報收到訊息（`ack`）的觀看者有流量控制（`realtime/flow.ts`，做法類似 BBR；連線時帶 `flow=1` 的——網頁版——從連線開始：第一個往返不送影像、遙測在途最多 2 KB，慢的連線不會一連上就被塞滿）：從回報學到連線最短的往返時間與送達速率（回報的位元組除以它們回來所花的時間，或送出所花的時間——若比較長：頁面忙過一陣後一起回來的回報不代表連線比較快；也從每則訊息的往返：比最短的往返多出的時間就是它佔用連線的時間，遠的連線也量得出速率——影格從任何訊息的最短往返算起，其他訊息只從連線空著時送出的訊息的最短往返算起：佔用連線很短的訊息若從排過隊的往返算起會看起來很快，第 53 輪審查時 2 KiB/s 的連線因此被當成三倍快），影像只在在途的量不超過「往返時間內送得到的量加上一小段排隊（0.25 秒、最多 64 KB 或各路同時到的影格、至少一個影格）」時才送，並依送達速率稍快一點的節奏送出；連線比送出的資料慢時，遙測在途最多是往返時間內送得到的量加 0.25 秒（遠的連線至少多一則），每台無人機只有最新一筆等著；送一個要超過 0.5 秒的影格不送（每 30 秒送一個重新量測；加上往返超過 2.5 秒的不送，也要連線送完全部遙測 5 秒後才送）；影格要佔用連線 0.1 秒以上時，等前面的資料快離開佇列才送下一個。訊息等待回報超過「以送達速率離開佇列再加往返時間」0.5 秒時判定壅塞：丟棄影格，持續 1 秒後每台無人機只保留最新一筆遙測；在途的資料送完之前不再送影像，這段期間在連線前排過隊的資料送達的速率就是連線此後的速率，往返時間也重新量（變遠的連線重新起步；量到之前，等待回報至少以壅塞期間看到的最短往返計——不會再被判定壅塞——但在途的量不以它計：排過隊的往返會讓在途的量變大、佇列就一直在）。往返時間沒有上限，遠的連線照樣收到全部遙測；系統與網路的緩衝區不會累積延遲——連線突然變慢的那一刻，已在路上的資料（約一個往返的影像量）仍要以新的速率送完，之後不再累積（`apps/server/test/flow-control.test.ts` 以模擬的各種連線驗證）。不回報的觀看者在 socket 緩衝超過 1 MB 時丟棄。無人機每 2 秒以 `ping` 量測時鐘，雲端取最近 10 秒內「無人機時鐘比雲端快多少」最小的上界（`packages/shared/src/clock.ts`；時鐘可能被調快時只採用新的量測），影格的擷取時間與遙測、ADS-B 的時間都換算成雲端時鐘轉給觀看者，並且不晚於「收到的時間減去最近最短的往返時間」：上行再慢也不會被當成比實際新——只有時鐘被調快、上行又同時更慢時才可能例外（見 `docs/LINK_PROTOCOL.md`）；還沒告訴雲端時間的無人機，資料當成連線建立時做出的。觀看者的 `ping` 由雲端以自己量到的往返時間回答，不轉送給無人機；每條連線與每位成員（所有連線合計）的訊息、同時的連線數、指令數（即時連線與 API 合計）、API 請求（多的在讀取內容前拒絕、1 秒後才回應）、影像切換與等待回覆的指令（每位成員也有）都有上限，不能控制無人機的角色送來的指令立即拒絕：不論開幾條連線，沒有人能塞住無人機的控制連線或拖慢別人的指令。沒有新資料的無人機不會收到讓它移動的指令與手動控制，群飛作業要讓它移動時改送懸停、它離開作業。
5. 飛行結束：依序執行 AI 分析、合規檢查、`flight.ended`／`flight.analyzed`／`alert.raised` Webhook、日誌簿自動匯出。
6. 斷線：保留飛行紀錄一段寬限時間（`ATHENA_LINK_LOSS_GRACE_S`）。重新連線就繼續記錄，否則標記為 aborted。

## AI 飛行分析（`flights/analysis.ts`）

* **規則診斷**：振動（ArduPilot 慣用門檻：30／60 m/s²）、馬達輸出不平衡與飽和、每顆電芯的電壓驟降與最低電壓、落地剩餘電量、GNSS 衛星數與 HDOP、姿態震盪（高通 RMS）、最大傾角、觸地垂直速度、斷線、自駕儀錯誤、失效保護觸發。
* **個體基線異常偵測**：與同一台無人機最近 20 次飛行比較耗電率、平均電流、振動、馬達不平衡的 z-score（> 2.5 警告，> 4 嚴重），在故障發生前找出機械劣化。
* **健康分數**：100 減去扣分（嚴重 −25，警告 −8）。
* **航線偏差**（任務飛行）：在局部投影中計算每個空中樣本到規劃航線最近航段的橫向距離，得到平均、95 百分位、最大值、超出 10 m 走廊的時間比例；把航段切成 5 m 小格標記實際飛過的部分得到完成度；高度偏差只計算航段中（第一次與最後一次到達規劃高度之間）。不計入健康分數。

## 維修與預測性維修（`maintenance/`）

* **保養排程**：每項工作可設定飛行時數、飛行次數、天數三種週期，任一先到為準；用量比例 ≥ 90% 為「即將到期」，≥ 100% 為「逾期」。完成時記錄當下用量並重新起算。`overdueAt()` 以當時的用量與當時之前最後一次完成紀錄，判斷過去某趟飛行起飛時是否有逾期保養（報表的合規段落使用）。
* **預測性維修**：每台無人機最近 60 趟飛行的分析指標對累計飛行時數做線性迴歸，推算到達門檻的剩餘時數。
* **通知**：伺服器啟動 15 秒後、每小時、每趟飛行結束時檢查；狀態改變才通知一次（`notified_status`、`maintenance_alerts`）。

## 空域衝突與合規

所有形狀都化為「核心幾何＋緩衝半徑」（點、折線、多邊形），邊在經緯度上是直線，取它兩端之間較短的方向——每一點的經度從前一點接下去（`unwrapLons`；多邊形最後一點回到第一點的那段也是），不從第一點起取，所以離第一點超過 180° 經度的形狀每一段也在它實際的位置（`packages/shared/src/geo.ts`；之前從第一點起取，第 56 輪審查）。相交、包含與否在以第一個形狀的第一點為準的局部等距投影中判斷——投影只是經緯度的縮放，經緯度上的直線在投影中仍是直線，判斷是精確的；每個形狀連同在東西方向相隔一圈（360°）、可能在要找的距離內的另一份一起比對（`copyShifts`）；不相交時，距離是球面上兩個形狀最近兩點的大圓距離（相交或包含時為 0）。投影東西向的尺度取參考點緯度的餘弦，離參考點遠的地方與實際不同：`shapeDistanceM` 先在投影中找出最近的一對邊，在球面上算出它們的距離，再把投影可能算得比實際遠、因而可能更近的每一對邊（投影中的距離不超過目前最近距離乘上投影與實際相差的倍數上界——`LocalProjection.spread` 依兩個形狀的緯度範圍與大圓向極點的彎曲算出）也在球面上算過。點到線段的球面距離（`pointSegmentM`）先在以該點為準的投影中找出線段上最近的點，再以牛頓法修正到球面上最近的點——每一步都留在已找到、位於最近點之前與之後的兩處之間（會超出時改取兩處的中點），直到一步沿線段移動不到 0.1 mm——取大圓距離：線段與距離 500 km、緯度 85° 以內誤差不到 0.1 mm（測試以細分線段比對；之前最多兩步，緯度 80–85°、300–500 km 的線段可差到約 15 cm，第 55 輪審查的一例差 3.86 mm）。所以不論從哪一端、哪個形狀算起，結果都一樣；之前距離直接在投影中計算，離參考點越遠誤差越大——緯度 80° 一條 50 km 的走廊在另一端的尺度差約 4.5%，同一條走廊從南往北畫判為沒有衝突、從北往南畫判為衝突（第 54 輪審查；緯度 60° 與 45° 在 5 km 外也一樣）。空域檢查預先投影一次的形狀（`airspace/volume.ts` 的 `PreparedVolume`）以同樣的方式計算，一般的形狀與 `shapeDistanceM` 的結果完全相同、繞極點的多邊形差不到 1 µm（測試在緯度 25°、80.5°、跨換日線的 -83° 與緯度 82–85° 繞極點的多邊形隨機比對，兩個方向）；對許多點的距離（`pointShapeDistance`）也一樣。邊繞著極點一圈的多邊形（`turnsRoundPole`：依序展開的經度回到第一點時多了或少了 360°）是它的邊與極點之間的極冠（`poleOf`：點的平均緯度那一側的極點）：投影中的環經過極點閉合（`LocalProjection.ringXYs`：從第一點東移或西移一圈的位置沿著極點那條線回到第一點），補上的邊都在極冠裡，外面的點到它的距離只取實際的邊；相交只看實際的邊（`segmentCrossesPolygon`），面積（`polygonAreaM2`）是球面上精確的值，外框延伸到那個極點。測繪與周界航線不接受這樣的區域，航線最佳化（`routeAround`）不在平面上繞行它，只說明哪一段航線離它不到緩衝距離（直接或繞過其他區域時）。離極點 1° 以內（緯度 ±89° 以上）的距離不保證正確。衝突檢查再加上高度區間與時間窗重疊：

* 禁航、限航、臨時限制：阻擋；
* 管制、危險區：需人工審核；
* 地面危害：50 m 內提出建議。

已核准的保留在所有組織之間共享，因為空域是共享的。授權申請在交易中先檢查再寫入，避免兩個重疊的申請同時被核准。

## 安全設計

請見 README 的「安全性」一節。重點：

* 所有權杖都只存雜湊；Webhook 與整合密鑰以 AES-256-GCM 加密；
* Cookie Session 搭配 CSRF 雙重提交；
* 依角色檢查權限，組織之間以 404 隔離；
* WebSocket 檢查 Origin；
* 對外連線阻擋內網位址，防止 SSRF；
* 上傳有大小限制，儲存路徑由伺服器產生。
