# Steering Switch

**車のステアリングボタンを、Bluetooth キーボードに。**

抵抗ラダー式のステアリングスイッチを ESP32 で読み取り、スマートフォンやタブレットへ Bluetooth LE のキー操作を送ります。音量や曲送りはもちろん、端末に登録したショートカットも呼び出せます。ボタンの判定値と操作は、日本語の Web 画面で実測しながら設定できます。

[最新のファームウェア](https://github.com/suzuking001/steering_sw/releases/latest) · [初回の使い方](#初回の使い方) · [回路図と基板設計](#回路図と基板設計) · [ESP32 なしで試す](#esp32-なしで-web-画面を試す)

![Steering Switch の Web 設定画面。ボタンごとの操作を一覧で確認できる](docs/images/readme/button-assignments.png)

*ボタン割当画面。掲載した Web 画面は、サンプルデータを使ったローカルプレビューのキャプチャです。*

## できること

| 機能 | 内容 |
| --- | --- |
| 押し方で操作を分ける | 短押し・ダブルクリック・長押しに個別の機能を割り当て。押すたびに機能を順番に切り替える設定も可能 |
| キー操作を組み合わせる | 音量・再生・曲送りのプリセットに加え、通常キー・修飾キー・メディアキー・ASCII 文字列・待ち時間を組み合わせたマクロを登録 |
| 実測してボタンを学習 | KEY1・KEY2 の各入力で最大16ボタン。電圧（mV）・ADC 値・推定抵抗値（Ω）から判定単位を選び、中心値と許容幅を設定 |
| 入力を波形で確認 | KEY1・KEY2 と GPIO34 の電圧をライブ表示。ボタンの押下や未押下時の値を見ながら校正 |
| 設定を保存・更新 | 設定を JSON でバックアップ・復元。初回の USB 書き込み後は Web 画面から GitHub Releases の更新を取得 |

```mermaid
flowchart LR
    Wheel["抵抗ラダー式<br/>ステアリングスイッチ"] -->|KEY1 / KEY2| Input["分圧・保護回路"]
    Input -->|ADC| ESP["ESP32<br/>入力判定とキー割当"]
    ESP -->|Bluetooth LE HID| Device["スマートフォン・タブレット"]
    Browser["日本語 Web 設定画面"] <-->|設定用 Wi-Fi| ESP
```

普段の操作には Bluetooth を使います。設定するときは、ESP32 が起動する設定用 Wi-Fi にスマートフォンや PC を直接つなげます。

## Web 画面

| ボタンの詳細設定 | 入力のライブモニター |
| --- | --- |
| [![スマートフォンで短押し・ダブルクリック・長押しを割り当てる画面](docs/images/readme/button-editor.png)](docs/images/readme/button-editor.png) | [![KEY1・KEY2・電源電圧のグラフと測定値を表示する画面](docs/images/readme/live-monitor.png)](docs/images/readme/live-monitor.png) |
| ボタンを押したまま「学習」で中心値を取り込み、押し方ごとに操作を選びます。 | ADC 値・校正電圧・推定抵抗値と直近30秒の電圧を確認できます。 |

[ボタン割当と本体設定の詳細](docs/operation.md) · [iPhone・iPad の設定例](docs/keyboard.md)

## 回路図と基板設計

### ESP32 DevKit で試す

初めて試す場合は、ESP32 DEVKIT V1 を USB 給電し、KEY1・KEY2 を1系統ずつ確認します。対象は線間の抵抗がボタン操作で変わる**受動抵抗ラダー式**のスイッチです。端子の位置や線色は車種ごとに異なるため、信号線と共通 GND を実測してください。

| 端子 | 役割 |
| --- | --- |
| GPIO36 / VP | KEY1 の ADC 入力 |
| GPIO39 / VN | KEY2 の ADC 入力 |
| GPIO34 / D34 | 保護済み 0〜3.3 V の電圧モニター／任意の ACC 検出 |
| GPIO25 | 標準ファームウェアの状態 LED |
| 3V3 / GND | 抵抗ラダー読み取り回路のプルアップ電源と共通 GND |

[基本配線と抵抗値・保護回路](docs/wiring.md) · [DevKit 30ピン版のユニバーサル基板配置図（PDF）](hardware/steering_sw_wroom32/devkit30-perfboard-layout.pdf)

> 車両の 12 V を ESP32 の電源端子・GPIO や抵抗ラダー入力へ直接接続しないでください。車載電源を使う場合は、逆接・電圧変動・過渡電圧対策のある安定化 5 V 電源を使用してください。

### 専用 PCB · ESP-WROOM-32 Rev. 0.3

USB-C 5 V 給電とスーパーキャパシタによる電源保持を備えた専用基板の設計です。**75 × 55 mm・4層・板厚 1.6 mm 想定**で、全実装部品を表面に配置しています。

| 表面の配線と部品配置 | 裏面の銅箔とスルーホール |
| --- | --- |
| [![ESP-WROOM-32 専用 PCB の表面銅箔・シルク・部品外形](docs/images/readme/pcb-front.png)](docs/images/readme/pcb-front.png) | [![専用 PCB を裏から見た銅箔・スルーホール](docs/images/readme/pcb-back.png)](docs/images/readme/pcb-back.png) |
| 上端に ESP-WROOM-32、左に抵抗ラダー入力、下端に USB-C を配置。モジュールのアンテナ部は板端から約 6 mm 張り出します。 | 表面と同じ外形を裏から見た図です。色は KiCad から書き出した銅箔層を見分けやすくするための表示色です。 |

[![専用基板の全体回路図。入力保護、USB-C 電源、ESP-WROOM-32、充電・電源保持、電源切替、3.3 V 電源を掲載](docs/images/readme/schematic.png)](docs/images/readme/schematic.png)

*回路図をクリックすると拡大できます。左上は KEY1・KEY2 の入力保護、右上は ESP-WROOM-32、下段は電源保持・電源切替・3.3 V 電源です。*

| 資料 | ファイル |
| --- | --- |
| KiCad 設計データ | [プロジェクト](hardware/steering_sw_wroom32/steering_sw_wroom32.kicad_pro) · [回路図](hardware/steering_sw_wroom32/steering_sw_wroom32.kicad_sch) · [PCB](hardware/steering_sw_wroom32/steering_sw_wroom32.kicad_pcb) · [実装図](hardware/steering_sw_wroom32/manufacturing/assembly-view.svg) |
| 製造・実装データ | [Gerbers.zip](hardware/steering_sw_wroom32/manufacturing/Gerbers.zip) · [部品表（BOM）](hardware/steering_sw_wroom32/manufacturing/BOM.csv) · [部品座標（CPL）](hardware/steering_sw_wroom32/manufacturing/CPL.csv) |
| 発注・検証 | [発注と初回通電の手順](hardware/steering_sw_wroom32/manufacturing/発注メモ.txt) · [KiCad DRC レポート](hardware/steering_sw_wroom32/manufacturing/PCB-DRC.txt) |

- **J1** は KEY1・KEY2・GND、**J2** は USB-C 5 V 給電、**J3** は書き込み用の 3.3 V UART です。
- GitHub Releases の `esp32dev` ビルドは状態 LED が GPIO25 です。専用基板の LED は GPIO12 につながるため、LED を使用する場合は [`src/runtime.cpp`](src/runtime.cpp) の `ledPin` を変更して専用基板向けにビルドします。専用基板の ACC 入力は未実装です。
- 保存済みの KiCad DRC は違反・未接続ともに0件です。通電、充電と電源保持、実車での動作は [発注メモ](hardware/steering_sw_wroom32/manufacturing/発注メモ.txt) と [検証チェックリスト](docs/verification.md) に沿って確認してください。

## 初回の使い方

1. **USB で書き込む。** PlatformIO と Node.js/npm を用意し、リポジトリのルートで以下を実行します。`python` は PlatformIO と同じ環境のものを使います。

   ```bash
   python -m pip install -r requirements-build.txt
   npm ci --prefix web
   pio run -e esp32dev -t upload
   pio device monitor -b 115200
   ```

2. **設定画面を開く。** シリアルに表示された `SteeringSW-xxxxxx` と `Password` を控え、その Wi-Fi に接続します。画面が自動で開かない場合はブラウザーに `http://192.168.4.1/` を入力します。接続案内はシリアルの `SETUP` で再表示できます。
3. **入力を校正する。** 「本体設定 → 入力のライブモニター」で未押下時と押下時の値を確認します。「ボタン割当」でボタンを開き、「学習 → 現在値を設定する → 適用して保存」の順に登録します。未押下範囲は、同じライブモニター内の「入力の詳細設定」で保存します。
4. **Bluetooth を登録する。** 操作する端末の Bluetooth 設定から **Steering Switch** を選びます。初期状態のキー送信は OFF です。校正と割り当てを確認したら「本体設定 → 動作設定」で送信を有効にし、停車中に各キー操作を試します。

[かんたん接続ガイド](docs/connection.md) · [旧版からの移行と Wi-Fi 経由の更新](docs/firmware-update.md)

## 開発と検証

### ESP32 なしで Web 画面を試す

Node.js 22 以降、npm、C++17 コンパイラーを用意します。ArduinoJson をまだ取得していなければ、初回に `pio pkg install -e esp32dev` を実行してください。

```bash
npm --prefix web run preview
```

ブラウザーで `http://127.0.0.1:4173/` を開くと、ボタン割当・機能割当・本体設定をサンプルデータで操作できます。保存した設定はサーバーを起動している間保持されます。

### ビルドとテスト

```bash
pio run -e esp32dev
scripts/test_native.sh
node --check web/app.js
node scripts/test_web.mjs --embedded
```

ビルド出力は `.pio/build/esp32dev/firmware.bin` です。HTML・CSS・JavaScript は圧縮してファームウェアに組み込みます。ブラウザーテストは Chromium 上で動き、HTTP・BLE の状態をシミュレートしながら実際の C++ 設定コーデックを使って検証します。

[API と設定 JSON の仕様](docs/api.md) · [検証記録と実機チェックリスト](docs/verification.md) · [ファームウェアのビルド履歴](https://github.com/suzuking001/steering_sw/actions/workflows/firmware-release.yml)
