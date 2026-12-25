# ⚔️ XFire 1.4.4 — Zafo Mods Multiplayer Server

سيرفر لعب جماعي متوافق مع بروتوكول **`xfire/1.4.4`** (`match-client.js`) مع:
- **1v1 في جهتين متقابلتين**:
  - اللاعب 1 (`side: A`): القفص الأحمر الجنوبي (`z: +20`, يتجه شمالاً)
  - اللاعب 2 (`side: B`): القفص الأحمر الشمالي (`z: -20`, يتجه جنوباً)
  - تبديل الجهتين تلقائياً في كل جولة جديدة!
- **وقت استعداد 5 ثوانٍ** + رفض الطلقات المبكرة (`prep`).
- **قتال كامل من السيرفر** بكل الأسلحة (`AK`, `Deagle`, `Shotgun`, `DIGO`, `XTO` + الدروع).
- **نظام حسابات** (`auth_register`, `auth_login`, `auth_token`).

## النشر المباشر على Render (بضغطة زر)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/zaywiah741-creator/xfire-zafo-mods)

## تشغيل محلي
```bash
npm start
```
ثم افتح `http://localhost:8080`.
