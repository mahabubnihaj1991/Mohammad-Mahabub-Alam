# Master Station

নিজের পিসিতে চলা ড্যাশবোর্ড: তিন ধরনের আয়ের পণ্য, ক্লিক, বিক্রি ও লাভের হিসাব। কোনো পেইড সার্ভিস লাগে না। এটি চেকআউট নয়: পেমেন্ট, লগইন বা পেআউট করে না।

## চালানো

Python 3.8 বা নতুন লাগবে।

1. `server.py`-তে ডাবল ক্লিক করুন, বা এই ফোল্ডারে `py server.py` চালান।
2. খুলুন http://localhost:8080
3. বন্ধ করতে সার্ভার উইন্ডোতে `Ctrl+C`।

`server.py` বদলালে রিস্টার্ট লাগে। পণ্য বা ছবি বদলালে শুধু পেজ রিলোড করুন।

## পণ্য যোগ করা

`products` ফোল্ডারের `products.json` Notepad-এ খুলুন। সার্ভার নিজের ফোল্ডার থেকে উপরের দিকে চার ধাপ পর্যন্ত এই ফোল্ডার খোঁজে, তাই `D:\shofity\products` নিজে থেকেই পায়।

1. একটি নমুনার `{ }` অংশে আসল তথ্য বসান, নতুন `id` দিন (ইংরেজি অক্ষর, সংখ্যা ও `-`)।
2. `"sample": false` করুন। নমুনায় ক্লিক বা বিক্রি লগ হয় না।
3. ছবি একই ফোল্ডারে রেখে নামটা `image_path`-এ দিন। `product-1.png` লিখলে `product-1.jpg` বা `product-1.png.jpeg`-ও পাবে।
4. পেজ রিলোড করুন। ভুল থাকলে কোন পণ্যে কী ভুল, পেজের উপরে দেখাবে।

একবার দেওয়া `id` পরে বদলাবেন না; আগের ক্লিক ও বিক্রি ওই `id`-তে জমা থাকে।

## তিন মোড

| মোড | ফিল্ড | হিসাব |
|---|---|---|
| **A** Amazon Affiliate | `amazon_price_usd`, `affiliate_url`, `estimated_commission_pct` (না দিলে 3) | দাম × কমিশন% |
| **B** Brand Partner | `brand_name`, `selling_price_usd`, `referral_url`, `discount_code`, `commission_pct` | দাম × কমিশন% |
| **C** সরাসরি অর্ডার | `supplier_cost_usd`, `shipping_cost_usd`, `payment_fee_pct` (2.9), `payment_fee_fixed_usd` (0.30), `target_margin_pct` (25), `selling_price_usd` | নিচে |

```
fee                       = selling_price × payment_fee_pct/100 + payment_fee_fixed
total_cost                = supplier_cost + shipping_cost + fee
recommended_selling_price = total_cost / (1 − target_margin/100)
                          = (supplier_cost + shipping_cost + payment_fee_fixed) / (1 − (target_margin + payment_fee_pct)/100)
net_profit                = selling_price − total_cost
```

ফি বিক্রির দামের উপর কাটে, তাই দ্বিতীয় লাইনের সমাধান করা রূপটি ব্যবহার হয়; ফল একই সূত্রের। উদাহরণ: খরচ $10 + শিপিং $5 → প্রস্তাবিত দাম $21.23, লাভ $5.31 (25%)।

`selling_price_usd` `null` থাকলে প্রস্তাবিত দাম ধরা হয়। **এই সূত্রে VAT, শুল্ক, রিটার্ন ও বিজ্ঞাপন নেই।** বিশেষ করে EU-র জন্য দাম ঠিক করার আগে নিচের সিমুলেটর দেখুন।

## লগ

- A ও B-র বোতাম চাপলে ক্লিক গোনা হয়। **শুধু এই পিসির এই পেজের ক্লিক।** Facebook বা অন্য জায়গার ক্লিক Amazon/ব্র্যান্ডের রিপোর্ট দেখে "হাতে এন্ট্রি" দিয়ে বসান।
- বিক্রি "অপেক্ষমাণ" হয়ে জমে; যাচাই করে অনুমোদন দিলে মোটে ঢোকে।
- মূল ডেটা `orders_log.jsonl`। `order_log.csv` তার Excel কপি, প্রতিবার নতুন করে লেখা হয়, তাই CSV-তে হাতে কিছু লিখবেন না। Excel-এ খোলা থাকলে আপডেট হয় না, পরের এন্ট্রিতে ঠিক হয়।
- দুটি ফাইলই `.gitignore`-এ। নিয়মিত ব্যাকআপ নিন।

## Shopify draft CSV

"Shopify draft CSV" বোতাম Mode C-র পণ্যের import ফাইল দেয় (সব `draft`, স্টোরে অদৃশ্য)। A ও B বাদ, কারণ সেগুলো আপনি বিক্রি করেন না। আসল Mode C পণ্য না থাকলে ফাইলে নমুনা থাকে; সেটা import করবেন না।

1. **আগে স্টোরের কারেন্সি USD করুন।** CSV-তে মুদ্রার নাম থাকে না; BDT স্টোরে 21.23 মানে ৳21.23 হবে।
2. Shopify Admin → Products → Import → ফাইলটি দিন ও প্রিভিউ মেলান।
3. ছবি Shopify-তে আলাদা আপলোড করুন; CSV শুধু ইন্টারনেটের ছবির লিংক নেয়, পিসির ফাইল নয়।
