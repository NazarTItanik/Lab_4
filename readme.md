**Architecture rationale completed**

I implemented a synchronous orchestration pattern, in such pattern each downstream service is called sequentially according to a strict order: payment service, inventory service, shipping service, notification service.

For purpose of convenient sequential execution of services, I wrote one versatile function callService(), requiring parameters like URL of the service, stepName, payload and trace. This function was applied each time I needed to call a downstream service.

Eventually I have achieved following flow:

- Payment service - \`/payment/authorize\` service is called to validate and process the payment, otherwise execution of further steps is not possible.
- Inventory service - \`/inventory/reserve\` is called strictly after payment service to reserve desired good.
- Shipping service - after calling inventory service with no errors, \`/shipping/create\` service is called to create a shipment.
- Notification service - finally if all previously mentioned steps succeeded causing no errors, \`/notification/send\` is called to notify buyer.

**Trace contract and timing**

Trace contract and its timings were realized inside of the previously mentioned function callService(). Straight before calling downstream services, I declared a constant trace, which is basically plain empty array to be filled in further steps. When callService() function is called, trace array is passed there as a last parameter. At the beginning of this function traceEntry object is created, which is gradually filled with following parameters: step, startedAt, status, finishedAt, durationMs. Status is assigned based on the execution outcome: "success" when the try block completes successfully, or "failure"/"timeout" when an error is caught. Regardless of the result we received, an error or a successful completion of the try block, this object is added to the trace array. In further steps filled array is added to saga-store.json as a steps field.

**Timeout behavior**

Timeout is also implemented in this function via Axios timeout. Inside the function when using axios.post I assign timeout: config.requestTimeoutMs. If service didn't respond within provided amount of time, it terminates causing a timeout and moving execution to catch block where I checked for error.code == "ECONNABORTED". Afterwards depending on this validation, I would return status code 504 if it's timeout and 422 if it's any other failure like compensation.

**Compensation strategy**

During sequential calling of the services, compensation is triggered when a step fails after previous steps:

- **If Inventory step fails** compensate_payment is called (refund the payment)
- **If Shipping step fails or times out**: compensate_inventory + compensate_payment are called (in reverse order)
- **If Notification step fails or times out**: compensate_inventory + compensate_payment are called (in reverse order)
- **If Payment step fails**: no any compensation occurs

For each of these steps executeCompensation() versatile function was used to reduce amount of written code.

**Idempotency policy**

Idempotency policy is placed in /checkout endpoint as all previous ones. There are 3 possible cases ensured:

- When it has same idempotency key, but different payload (body). It triggers 409 error and returns idempotency_payload_mismatch code.
- The same idempotency key and the same payload returns successful 200 httpStatus and replays an existing stored response.
- The same idempotency key and same payload, but order is still in progress. Such case returns 409 HTTP code (idempotency conflict);

**Restart-safe persistence**

/data/idempotency-store.json and /data/saga-store.json are logged at each possible state regardless it is failure or success (in-progress or terminal states). After restarting container all information stored previously is easily extracted if needs to be filled again.

**AI-usage note**

AI was used for general architecture purposes: explanation of the written code, general structure of main /checkout endpoint and writing console.logs in a more convenient way. The rest of the logical aspects were implemented manually. Also I used AI to correct manually written codes if there is a mistake to understand it's occurred and why.