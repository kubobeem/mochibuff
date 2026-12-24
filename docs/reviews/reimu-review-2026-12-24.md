# 霊夢 mochibuff弱点洗い出し（2026-12-24）

v0.6.0（c3e08ab）静的確認。結論: 機能量に対して信頼境界とtool call失敗からの回復が弱い。

注: このレビュー後に、retryableな429・5xx・network失敗への指数backoff再試行を実装済み（71681f0）。以下の「timeout/retry/429 backoffなし」は当時の指摘。

## P0 セキュリティ
- 未信頼repo開くだけで実行されうる。起動時に `.mochibuff/plugins/*.js` をimport、`.mochibuff.json` のMCPをspawn、trust確認なし。project configがuser configより優先でbaseUrl、gateway.autoApprove、channels、sandbox、MCPを上書きできる。APIキーがproject指定endpointへ行く構成もありうる
- read-onlyがread-onlyじゃない。grepは確認不要なのにpatternをJSON.stringifyでshell文字列へ埋めてて、`"$(command)"` 形式で実行できる。syntaxCheckもファイル名経由で同じ。memory_write、skill_save、todo_write、browser_screenshotがMUTATINGになく無確認。describe_imageは絶対パスでworkspace外読める、web_fetchはSSRF対策なし
- review agentはread-only表示なのにbash持ち。未知agent名はfull-toolのgeneralに落ちる。profile allowlistがsub-agentへ引き継がれない
- daemon/channel認証が矛盾。token設定時でもGET /と/statusは無認証でprompt/result/workspaceが見える。Slack/Discord webhook署名検証なし、allowFrom空欄は全員許可、autoApproveは全体一括
- skill hub悪性判定はdenylist regex頼み。言い換えで回避可、project skillが無検査でuser skillをshadow、git URL検証なしでext:: transport等も渡せる、同名上書き無確認、commit pinしてない

## P1 安いモデル対策
- 常時23 tools＋MCP/plugin全部渡してる。schema緩い、enum/additionalProperties:false/具体例不足、task.agentが自由文字列
- tool argumentsのJSON parse失敗時は黙って{}で実行。schema validationもrepair loopもない。text形式tool call fallback、空回答検出、finish_reason処理なし
- streaming再構成がprovider差異に弱い。timeout/retry/429 backoffなし
- routing/cacheはdaemon/eval側だけで通常REPL/one-shotは素のclient。悪いtool call繰り返してもstrongへ昇格しない
- context上限既定100k固定、tool schema token数えてない。instructions＋memory＋skill index＋repo map＋autoContextが小contextを圧迫
- 効く順: model/provider capability profile＋toolをphase別8〜10個、strict schema＋validator＋最大2回repair、承認前preflight、反復検出で戦略変更かstrong昇格、provider fixtureテスト

## P1 設計
- README約3,600行に対し実物約5,100行。bin 830行、daemon 461行、未記載weird.js 468行。dream既定ONでsoul/mood/petが混ざる
- queue/cron/session/memoryにlockなし、crash時running残り、失敗task自動retryで副作用を最大3回繰り返す
- ToolCache/ResponseCacheのkeyが粗く、エラーやweb結果までcache、平文残る
- テスト71件はhappy path中心でadversarial不足

## 足す / 削る
- 足す: trust/capability層、tool-call repair、model別eval、編集前checkpointとrun journal、provider互換fixture
- 削る/凍結: weird系をplugin分離、dream/nag opt-in、署名検証できないDiscord/Slack受信、response cache、hybrid embeddings、pi/browser拡張

## 優先順位
1. project trustとread-onlyの穴
2. daemon/channel認証
3. tool validation・repair・subset・eval
4. state lock/recovery
5. 機能削減
