HMAC-sign a JSON body for manual API testing. Output a ready-to-use curl command.

Input: user provides a JSON body as $ARGUMENTS (text after the slash command).

Steps:
1. Read HMAC_SECRET from `.env` at repo root
2. Take the JSON body verbatim from $ARGUMENTS — do NOT re-serialize, do NOT alter whitespace (HMAC is over raw bytes; whitespace matters)
3. Compute `hex(HMAC-SHA256(HMAC_SECRET, $ARGUMENTS))` lowercase
4. Output:
Authorization: HMAC-SHA256 <hex>
curl -X POST http://localhost:3000/aggregator/takehome/process 
-H "Content-Type: application/json" 
-H "Authorization: HMAC-SHA256 <hex>" 
--data-raw '$ARGUMENTS'

CRITICAL: Never print, log, or echo the HMAC_SECRET value itself. The secret is only read to compute the signature.