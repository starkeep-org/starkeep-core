# STA-353 late findings

## Step 7: Test tiers and PR (slice A)

1. The full unit tier on c70c5602 failed CLOUD-SETUP-089's admin-web test: the test still used a 220-character domain, which no longer fits the cloud data server role's quota beside the notice grants, so a developer saw a red unit run on correct code. The admin-installer twin test already used the 172-character domain of decision "The custom domain cap drops to fit the IoT grants". [fixed]
2. Tier 3 on 5af467b9 failed ACCESS-411: API Gateway answered 404 to `POST /apps/{appId}/push/ticket`, because the program declared no gateway route for it, so no device could ever get a notice ticket and every device kept polling. The unit and integration tests call the handler directly and could not show it. [fixed]
