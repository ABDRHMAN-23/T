# خطوات ربط ونشر مساعد المكتب الجيبي

## 1) Supabase
1. افتح SQL Editor.
2. شغّل `supabase/00_fresh_install.sql` على المشروع الجديد/الفارغ.
3. من Authentication > Providers فعّل Email.
4. من Project Settings > API استخدم Project URL وPublishable/Anon Key.

## 2) متغيرات الخادم
ضع القيم في Vercel Environment Variables:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `APP_URL`
- `ALLOWED_ORIGIN`
- `PASSWORD_RESET_REDIRECT_URL`
- `STRIPE_SECRET_KEY` (بعد إعداد Stripe)
- `STRIPE_WEBHOOK_SECRET`
- `CRON_SECRET`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_PHONE_NUMBER`
- `ANTHROPIC_API_KEY`

لا تضع `SUPABASE_SERVICE_ROLE_KEY` في ملفات الواجهة أو GitHub.

## 3) Vercel
اربط المستودع أو ارفع المشروع، ثم أضف Environment Variables نفسها للـProduction. شغّل Deploy.

## 4) بعد ظهور نطاق Vercel
غيّر:
- `APP_URL` إلى نطاق Vercel.
- `ALLOWED_ORIGIN` إلى نفس النطاق.
- `PASSWORD_RESET_REDIRECT_URL` إلى مسار الموقع المناسب.

ثم في Supabase Authentication > URL Configuration أضف نطاق Vercel إلى Site URL / Redirect URLs.

## 5) Stripe
أضف Webhook إلى مسار: `/webhooks/stripe`، واستخدم `STRIPE_WEBHOOK_SECRET`.

## 6) Twilio
اضبط Webhooks الخاصة بالرسائل والمكالمات على نطاق الموقع المنشور، ثم اختبر SMS قبل الانتقال إلى الاستخدام التجاري.

## 7) Cron
شغّل endpoint الأتمتة المحمي بـ`CRON_SECRET` من Vercel Cron أو أداة جدولة خارجية، بعد التحقق من المسار الموجود في `server/index.js`.

## 8) اختبار قبل الإنتاج
جرّب: التسجيل، إضافة عميل، موعد، حجز عام، عرض سعر، موافقة، فاتورة، دفع تجريبي، تذكير، رفع صورة، وتسجيل خروج.
