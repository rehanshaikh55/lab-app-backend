# Labzy Backend — API Integration Guide

> This document is intended as a complete reference for AI-assisted frontend integration. Every endpoint, request shape, response shape, authentication requirement, and error code is described here.

---

## Table of Contents

1. [Server Configuration](#1-server-configuration)
2. [Authentication & Token Management](#2-authentication--token-management)
3. [Request / Response Conventions](#3-request--response-conventions)
4. [Error Handling](#4-error-handling)
5. [Auth Endpoints](#5-auth-endpoints)
6. [Profile Endpoints](#6-profile-endpoints)
7. [Lab Endpoints](#7-lab-endpoints)
8. [Test Endpoints](#8-test-endpoints)
9. [Booking Endpoints](#9-booking-endpoints)
10. [Report Endpoints](#10-report-endpoints)
11. [Subscription Endpoints](#11-subscription-endpoints)
12. [Partner (Lab Owner) Endpoints](#12-partner-lab-owner-endpoints)
13. [Role Reference](#13-role-reference)
14. [Common Data Shapes](#14-common-data-shapes)

---

## 1. Server Configuration

| Property | Value |
|---|---|
| Base URL (dev) | `http://localhost:3000` |
| API prefix | `/api` |
| Framework | Fastify 5.x |
| Database | MongoDB |
| File storage | Firebase Storage |
| Default content-type | `application/json` |

### Domains

| Purpose | Host | Notes |
|---|---|---|
| API | Render service URL (or `api.labzy.co.in` if added) | `/api/*` works on every host |
| Admin panel | `apus.labzy.co.in` | set `ADMIN_HOST=apus.labzy.co.in`; `/` redirects to `/admin`, `/admin` is 404 elsewhere |
| Lab-owner dashboard | `dashboard.labzy.co.in` | add to CORS: `PARTNER_DASHBOARD_URL=https://dashboard.labzy.co.in` (or `CORS_ORIGINS`) |

All routes below are relative to `/api`. Example: `POST /api/auth/login`.

---

## 2. Authentication & Token Management

### Token Types

| Token | Lifetime | Header/Field |
|---|---|---|
| Access token | 15 minutes | `Authorization: Bearer <accessToken>` |
| Refresh token | 7 days | Body field `refreshToken` |

- Access token payload: `{ id: userId }`
- Algorithm: HS256
- Refresh token is hashed and stored server-side; only one valid refresh token per user at a time.

### Token Usage

Every **protected** endpoint requires:

```
Authorization: Bearer <accessToken>
```

When the access token expires, call `POST /api/auth/refresh` with the refresh token to get a new pair. If the refresh token has also expired, the user must log in again.

### CORS

| Environment | Allowed origins |
|---|---|
| Development | All (`*`) |
| Production | `FRONTEND_URL`, the Labzy landing site, and every origin in the comma-separated `CORS_ORIGINS` env value (add the partner dashboard's URL there) |

Allowed methods: `GET, POST, PUT, PATCH, DELETE, OPTIONS`. Allowed request headers: `Content-Type`, `Authorization`, `X-Lab-Id` (see 12.16).

---

## 3. Request / Response Conventions

- All request bodies must be `Content-Type: application/json` unless noted (file upload uses `multipart/form-data`).
- Dates in requests: ISO 8601 string, e.g. `"2024-06-15"` or `"2024-06-15T09:00:00Z"`.
- ObjectIds in responses: 24-char hex strings.
- Pagination uses `page` (1-based) and `limit` query params; responses include `total`, `page`, `limit`, `pages`.

---

## 4. Error Handling

All errors follow [RFC 7807](https://datatracker.ietf.org/doc/html/rfc7807) Problem Details format:

```json
{
  "type": "https://labzy.in/errors/ERROR_CODE",
  "title": "Human-Readable Title",
  "status": 400,
  "detail": "Detailed message explaining what went wrong",
  "instance": "/api/path/that/failed"
}
```

### Error Code Reference

| Code | HTTP Status | When |
|---|---|---|
| `UNAUTHORIZED` | 401 | Missing, expired, or invalid JWT |
| `FORBIDDEN` | 403 | Authenticated but insufficient role |
| `NOT_FOUND` | 404 | Resource does not exist |
| `VALIDATION_ERROR` | 400 | Invalid request body / params |
| `CONFLICT` | 409 | General business logic violation |
| `SLOT_UNAVAILABLE` | 409 | Slot is fully booked |
| `LAB_CLOSED` | 422 | Lab is not open on the requested date |
| `INVALID_BOOKING_TRANSITION` | 409 | Booking status change not allowed |
| `INVALID_SUBSCRIPTION_STATE` | 409 | Subscription state change not allowed |
| `REPORT_ACCESS_DENIED` | 403 | User is not authorised to view this report |
| `FILE_TOO_LARGE` | 413 | Uploaded file exceeds 10 MB |
| `INVALID_FILE_TYPE` | 415 | Only PDF files are accepted |

---

## 5. Auth Endpoints

### 5.1 Register

```
POST /api/auth/register
```

**Auth:** None

**Request body:**
```json
{
  "name": "string (required, minLength: 2)",
  "email": "string (required, valid email)",
  "password": "string (required, minLength: 6)",
  "phone": "string (optional)",
  "role": "CUSTOMER | LAB_OWNER (optional, default: CUSTOMER)"
}
```

**Response 201:**
```json
{
  "accessToken": "string",
  "refreshToken": "string",
  "user": {
    "id": "ObjectId",
    "name": "string",
    "email": "string",
    "roles": ["CUSTOMER"]
  }
}
```

---

### 5.2 Login

```
POST /api/auth/login
```

**Auth:** None

**Request body:**
```json
{
  "email": "string (required)",
  "password": "string (required)"
}
```

**Response 200:**
```json
{
  "accessToken": "string",
  "refreshToken": "string",
  "user": {
    "id": "ObjectId",
    "name": "string",
    "email": "string",
    "roles": ["string"]
  }
}
```

---

### 5.3 Refresh Token

```
POST /api/auth/refresh
```

**Auth:** None

**Request body:**
```json
{
  "refreshToken": "string (required)"
}
```

**Response 200:**
```json
{
  "accessToken": "string",
  "refreshToken": "string"
}
```

---

### 5.4 Forgot Password

```
POST /api/auth/forgot-password
```

**Auth:** None

**Request body:**
```json
{
  "email": "string (required)"
}
```

**Response 200:** (always the same regardless of whether the email exists — prevents enumeration)
```json
{
  "message": "If that email exists, a reset link was sent"
}
```

---

### 5.5 Reset Password

```
POST /api/auth/reset-password/:token
```

**Auth:** None

**URL params:**
- `token` — the token embedded in the reset-password email link

**Request body:**
```json
{
  "newPassword": "string (required, minLength: 6)"
}
```

**Response 200:**
```json
{
  "message": "Password reset successfully"
}
```

---

### 5.6 Logout

```
POST /api/auth/logout
```

**Auth:** Required

**Response 200:**
```json
{
  "message": "Logged out successfully"
}
```

---

## 6. Profile Endpoints

### 6.1 Get My Profile

```
GET /api/me
```

**Auth:** Required

**Response 200:**
```json
{
  "user": {
    "_id": "ObjectId",
    "name": "string",
    "email": "string",
    "phone": "string",
    "roles": ["string"],
    "gender": "male | female | other | prefer_not_to_say",
    "birthDate": "ISO date string",
    "fcmToken": "string",
    "addresses": [
      {
        "_id": "ObjectId",
        "label": "string",
        "line1": "string",
        "line2": "string",
        "city": "string",
        "state": "string",
        "zipCode": "string",
        "country": "string"
      }
    ],
    "location": {
      "type": "Point",
      "coordinates": [longitude, latitude]
    },
    "createdAt": "ISO date string",
    "updatedAt": "ISO date string"
  }
}
```

---

### 6.2 Update Profile

```
PUT /api/profile
```

**Auth:** Required

**Request body:** (all fields optional)
```json
{
  "name": "string",
  "phone": "string",
  "fcmToken": "string",
  "gender": "male | female | other | prefer_not_to_say",
  "birthDate": "ISO date string"
}
```

**Response 200:** Updated user object (same shape as `GET /api/me`)

---

### 6.3 Add Address

```
POST /api/addresses
```

**Auth:** Required

**Request body:**
```json
{
  "label": "string (optional, default: 'Home')",
  "line1": "string (required)",
  "line2": "string (optional)",
  "city": "string (required)",
  "state": "string (required)",
  "zipCode": "string (required)",
  "country": "string (optional, default: 'India')"
}
```

**Response 201:**
```json
{
  "addresses": [
    {
      "_id": "ObjectId",
      "label": "string",
      "line1": "string",
      "line2": "string",
      "city": "string",
      "state": "string",
      "zipCode": "string",
      "country": "string"
    }
  ]
}
```

---

### 6.4 Update Address

```
PUT /api/addresses/:id
```

**Auth:** Required

**URL params:** `id` — address `_id`

**Request body:** (all fields optional)
```json
{
  "label": "string",
  "line1": "string",
  "line2": "string",
  "city": "string",
  "state": "string",
  "zipCode": "string",
  "country": "string"
}
```

**Response 200:** `{ "addresses": [...] }`

---

### 6.5 Delete Address

```
DELETE /api/addresses/:id
```

**Auth:** Required

**URL params:** `id` — address `_id`

**Response 200:** `{ "addresses": [...] }` (remaining addresses)

---

### 6.6 Update Location

```
POST /api/location
```

**Auth:** Required

**Request body:** (provide either `address` OR `latitude`+`longitude`)
```json
{
  "address": "string (optional — geocoded to coordinates)",
  "latitude": "number (optional)",
  "longitude": "number (optional)"
}
```

**Response 200:**
```json
{
  "user": { /* full user object */ },
  "resolvedAddress": "string"
}
```

---

## 7. Lab Endpoints

### 7.1 Get All Labs

```
GET /api/labs
```

**Auth:** Required

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `search` | string | No | Case-insensitive name search |
| `city` | string | No | Filter by city |
| `isActive` | string | No | `true` \| `false` |
| `isVerified` | string | No | `true` \| `false` |
| `sortBy` | string | No | `name` \| `rating` \| `createdAt` (default: `createdAt`) |
| `order` | string | No | `asc` \| `desc` (default: `desc`) |
| `page` | integer | No | Default 1 |
| `limit` | integer | No | Default 20, max 100 |

**Response 200:**
```json
{
  "labs": [
    {
      "_id": "ObjectId",
      "owner": { "_id": "ObjectId", "name": "string", "email": "string", "phone": "string" },
      "name": "string",
      "address": { /* address object */ },
      "location": { "type": "Point", "coordinates": [lng, lat] },
      "phone": "string",
      "email": "string",
      "certifications": ["string"],
      "openingHours": { /* day map */ },
      "slotMatrix": { "duration": "number", "intervalMinutes": "number", "maxBookingsPerSlot": "number" },
      "rating": "number",
      "totalRatings": "number",
      "isActive": "boolean",
      "isVerified": "boolean",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ],
  "total": "number",
  "page": "number",
  "limit": "number",
  "pages": "number"
}
```

---

### 7.3 Get Nearby Labs

```
GET /api/labs/nearby
```

**Auth:** Required

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `lat` | number | Yes | User latitude |
| `lng` | number | Yes | User longitude |
| `radius` | integer | No | Metres, default 5000 |
| `minRating` | number | No | Minimum rating filter |
| `page` | integer | No | Default 1 |
| `limit` | integer | No | Default 20 |

**Response 200:**
```json
{
  "labs": [
    {
      "_id": "ObjectId",
      "owner": "ObjectId",
      "name": "string",
      "address": { /* address object */ },
      "location": { "type": "Point", "coordinates": [lng, lat] },
      "phone": "string",
      "email": "string",
      "certifications": ["string"],
      "openingHours": {
        "monday": { "open": "HH:MM", "close": "HH:MM", "isClosed": false },
        "tuesday": { "open": "HH:MM", "close": "HH:MM", "isClosed": false },
        "wednesday": { "open": "HH:MM", "close": "HH:MM", "isClosed": false },
        "thursday": { "open": "HH:MM", "close": "HH:MM", "isClosed": false },
        "friday": { "open": "HH:MM", "close": "HH:MM", "isClosed": false },
        "saturday": { "open": "HH:MM", "close": "HH:MM", "isClosed": true },
        "sunday": { "open": "HH:MM", "close": "HH:MM", "isClosed": true }
      },
      "slotMatrix": {
        "duration": "number (minutes)",
        "intervalMinutes": "number",
        "maxBookingsPerSlot": "number (default: 5)"
      },
      "rating": "number",
      "totalRatings": "number",
      "isActive": "boolean",
      "isVerified": "boolean",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ],
  "count": "number"
}
```

---

### 7.4 Get Lab by ID

```
GET /api/labs/:id
```

**Auth:** Required

**URL params:** `id` — lab `_id`

**Response 200:**
```json
{
  "lab": { /* same shape as labs array item above, owner field populated */ }
}
```

---

### 7.5 Get Lab Tests

```
GET /api/labs/:id/tests
```

**Auth:** Required

**URL params:** `id` — lab `_id`

**Response 200:**
```json
{
  "tests": [
    {
      "_id": "ObjectId",
      "lab": "ObjectId",
      "name": "string",
      "category": "string",
      "description": "string",
      "price": "number",
      "sampleRequirements": "string",
      "turnaroundHours": "number",
      "isActive": "boolean",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ]
}
```

---

### 7.6 Get Lab Available Slots

```
GET /api/labs/:id/slots
```

**Auth:** Required

**URL params:** `id` — lab `_id`

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `date` | string | Yes | Format: `YYYY-MM-DD` |

**Response 200:**
```json
{
  "date": "YYYY-MM-DD",
  "slots": [
    {
      "start": "HH:MM",
      "end": "HH:MM",
      "available": "boolean",
      "booked": "number",
      "capacity": "number"
    }
  ]
}
```

> **Frontend note:** Only show slots where `available === true`. If the lab is closed on the selected date the server returns `LAB_CLOSED` (422).

---

## 8. Test Endpoints

### 8.1 Search / List All Tests

```
GET /api/tests
```

**Auth:** Required

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `q` | string | No | Full-text search on name and category |
| `category` | string | No | Case-insensitive category filter |
| `minPrice` | number | No | |
| `maxPrice` | number | No | |
| `sortBy` | string | No | `price` \| `name` \| `turnaroundHours` \| `createdAt` (default: `price`) |
| `order` | string | No | `asc` \| `desc` (default: `asc`) |
| `page` | integer | No | Default 1 |
| `limit` | integer | No | Default 20, max 100 |

**Response 200:**
```json
{
  "tests": [
    {
      "_id": "ObjectId",
      "lab": {
        "_id": "ObjectId",
        "name": "string",
        "address": { /* address object */ },
        "rating": "number",
        "certifications": ["string"],
        "isActive": "boolean"
      },
      "name": "string",
      "category": "string",
      "description": "string",
      "price": "number",
      "sampleRequirements": "string",
      "turnaroundHours": "number",
      "isActive": "boolean",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ],
  "total": "number",
  "page": "number",
  "limit": "number",
  "pages": "number"
}
```

---

## 9. Booking Endpoints

### Booking Status Flow

```
PENDING ──► CONFIRMED ──► COLLECTED ──► COMPLETED
    │            │
    └────────────┴──► CANCELLED
```

- Pending bookings expire after 15 minutes (slot hold released).
- CUSTOMER can cancel, and the lab can reject, only **before the sample is collected** (pre-collection statuses: PENDING, CONFIRMED, ASSISTANT_ASSIGNED, ON_THE_WAY; ARRIVED has no cancel transition). From COLLECTED onwards both are `409 INVALID_BOOKING_TRANSITION`.
- LAB_OWNER can accept (PENDING → CONFIRMED) or reject (pre-collection → CANCELLED).
- COLLECTED → CANCELLED is a Labzy-admin action only (AdminJS **Cancel after collection**, see 12.23); it reverses the booking's dues.
- Patient booking payloads carry `pricing` with only `labPrice`, `collectionFee`, `convenienceFee`, `couponDiscount`, `patientPays` (assistant payloads: only `patientPays`). Legacy bookings have no `pricing`.

---

### 9.1 Create Booking

```
POST /api/bookings
```

**Auth:** Required | **Role:** CUSTOMER

**Request body:**
```json
{
  "labId": "string (required)",
  "testIds": ["string"] (required, at least 1 test ID)",
  "scheduledDate": "YYYY-MM-DD (required)",
  "slot": {
    "start": "HH:MM (required)"
  },
  "collectionType": "HOME | IN_LAB (required)",
  "userAddressId": "string (required when collectionType is HOME)"
}
```

**Response 201:**
```json
{
  "booking": {
    "_id": "ObjectId",
    "user": "ObjectId",
    "lab": "ObjectId",
    "tests": ["ObjectId"],
    "subscription": "ObjectId | null",
    "scheduledDate": "ISO date string",
    "slot": { "start": "HH:MM", "end": "HH:MM" },
    "status": "PENDING",
    "collectionType": "HOME | IN_LAB",
    "userAddress": { /* address snapshot */ },
    "totalAmount": "number",
    "labAssistant": "ObjectId | null",
    "report": "ObjectId | null",
    "cancelReason": "string | null",
    "slotHoldExpiry": "ISO date string",
    "createdAt": "ISO date string",
    "updatedAt": "ISO date string"
  }
}
```

**Common errors:** `SLOT_UNAVAILABLE` (409), `LAB_CLOSED` (422), `NOT_FOUND` (404)

---

### 9.2 List My Bookings

```
GET /api/bookings
```

**Auth:** Required

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `status` | string | No | `PENDING` \| `CONFIRMED` \| `COLLECTED` \| `COMPLETED` \| `CANCELLED` |
| `page` | integer | No | Default 1 |
| `limit` | integer | No | Default 20 |

**Response 200:**
```json
{
  "bookings": [
    {
      "_id": "ObjectId",
      "lab": { "_id": "ObjectId", "name": "string", "address": { /* ... */ } },
      "tests": [ { "_id": "ObjectId", "name": "string", "price": "number" } ],
      "scheduledDate": "ISO date string",
      "slot": { "start": "HH:MM", "end": "HH:MM" },
      "status": "string",
      "collectionType": "string",
      "totalAmount": "number",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ],
  "total": "number",
  "page": "number",
  "limit": "number"
}
```

---

### 9.3 Get Booking by ID

```
GET /api/bookings/:id
```

**Auth:** Required

**URL params:** `id` — booking `_id`

**Response 200:**
```json
{
  "booking": {
    "_id": "ObjectId",
    "lab": {
      "_id": "ObjectId",
      "name": "string",
      "address": { /* ... */ },
      "phone": "string"
    },
    "tests": [
      {
        "_id": "ObjectId",
        "name": "string",
        "price": "number",
        "sampleRequirements": "string"
      }
    ],
    "labAssistant": { "_id": "ObjectId", "name": "string", "phone": "string" },
    "report": { /* report object or null */ },
    "status": "string",
    "slot": { "start": "HH:MM", "end": "HH:MM" },
    "totalAmount": "number",
    "collectionType": "string",
    "userAddress": { /* ... */ },
    "cancelReason": "string | null",
    "createdAt": "ISO date string",
    "updatedAt": "ISO date string"
  }
}
```

---

### 9.4 Cancel Booking

```
POST /api/bookings/:id/cancel
```

**Auth:** Required

**URL params:** `id` — booking `_id`

**Request body:**
```json
{
  "reason": "string (optional)"
}
```

**Response 200:**
```json
{
  "booking": { /* updated booking with status: CANCELLED */ }
}
```

**Allowed from:** pre-collection statuses only (PENDING, CONFIRMED, ASSISTANT_ASSIGNED, ON_THE_WAY)  
**Error:** `INVALID_BOOKING_TRANSITION` (409) once the sample is collected (COLLECTED, PROCESSING, COMPLETED) or if already CANCELLED

---

### 9.5 Get Booking Report

```
GET /api/bookings/:id/report
```

**Auth:** Required

**URL params:** `id` — booking `_id`

**Response 200:**
```json
{
  "signedUrl": "string (Firebase Storage signed URL, valid for limited time)",
  "issuedAt": "ISO date string"
}
```

> Use `signedUrl` to download/display the PDF report. The URL expires; do not store it long-term.

---

## 10. Report Endpoints

### 10.1 Get Report by ID

```
GET /api/reports/:id
```

**Auth:** Required

**URL params:** `id` — report `_id`

**Response 200:**
```json
{
  "signedUrl": "string",
  "issuedAt": "ISO date string"
}
```

**Error:** `REPORT_ACCESS_DENIED` (403) if the authenticated user does not own the associated booking.

---

## 11. Subscription Endpoints

### Subscription Status Flow

```
ACTIVE ──► PAUSED ──► ACTIVE
  │
  └──► CANCELLED (terminal)
```

---

### 11.1 Create Subscription

```
POST /api/subscriptions
```

**Auth:** Required | **Role:** CUSTOMER

**Request body:**
```json
{
  "labId": "string (required)",
  "testId": "string (required)",
  "frequency": "WEEKLY | MONTHLY | CUSTOM (required)",
  "customIntervalDays": "integer >= 1 (required when frequency is CUSTOM)",
  "autoPayment": "boolean (optional)",
  "startDate": "YYYY-MM-DD (optional)"
}
```

**Response 201:**
```json
{
  "subscription": {
    "_id": "ObjectId",
    "user": "ObjectId",
    "lab": "ObjectId",
    "test": "ObjectId",
    "frequency": "string",
    "customIntervalDays": "number | null",
    "nextBookingDate": "ISO date string",
    "autoPayment": "boolean",
    "status": "ACTIVE",
    "lastRunAt": "ISO date string | null",
    "retryCount": "number",
    "createdAt": "ISO date string",
    "updatedAt": "ISO date string"
  }
}
```

---

### 11.2 List My Subscriptions

```
GET /api/subscriptions
```

**Auth:** Required

**Response 200:**
```json
{
  "subscriptions": [
    {
      "_id": "ObjectId",
      "lab": { "_id": "ObjectId", "name": "string" },
      "test": { "_id": "ObjectId", "name": "string", "price": "number" },
      "frequency": "string",
      "nextBookingDate": "ISO date string",
      "autoPayment": "boolean",
      "status": "ACTIVE | PAUSED | CANCELLED",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ]
}
```

---

### 11.3 Get Subscription by ID

```
GET /api/subscriptions/:id
```

**Auth:** Required

**URL params:** `id` — subscription `_id`

**Response 200:** `{ "subscription": { /* full subscription object */ } }`

---

### 11.4 Update Subscription

```
PUT /api/subscriptions/:id
```

**Auth:** Required

**URL params:** `id` — subscription `_id`

**Request body:** (all optional)
```json
{
  "frequency": "WEEKLY | MONTHLY | CUSTOM",
  "customIntervalDays": "integer >= 1",
  "autoPayment": "boolean"
}
```

**Response 200:** `{ "subscription": { /* updated object */ } }`

---

### 11.5 Pause Subscription

```
POST /api/subscriptions/:id/pause
```

**Auth:** Required

**URL params:** `id` — subscription `_id`

**Response 200:** `{ "subscription": { /* status: PAUSED */ } }`

**Error:** `INVALID_SUBSCRIPTION_STATE` (409) if not currently ACTIVE

---

### 11.6 Resume Subscription

```
POST /api/subscriptions/:id/resume
```

**Auth:** Required

**URL params:** `id` — subscription `_id`

**Response 200:** `{ "subscription": { /* status: ACTIVE */ } }`

**Error:** `INVALID_SUBSCRIPTION_STATE` (409) if not currently PAUSED

---

### 11.7 Cancel Subscription

```
POST /api/subscriptions/:id/cancel
```

**Auth:** Required

**URL params:** `id` — subscription `_id`

**Response 200:** `{ "subscription": { /* status: CANCELLED */ } }`

**Note:** This is a terminal state — a cancelled subscription cannot be resumed.

---

## 12. Partner (Lab Owner) Endpoints

All endpoints in this section require **Auth** and one of the roles **LAB_OWNER** or **LAB_RECEPTIONIST**; sections 12.16 and 12.17 list which endpoints are owner-only. They act on the lab chosen by the `X-Lab-Id` header (12.16) and only ever return data for that lab. Commission is never shown to lab owners or staff (12.17). Sections 12.16 to 12.23 cover branches, onboarding, catalog, earnings and the other newer endpoints.

---

### 12.1 Get Today's Bookings

```
GET /api/partner/bookings/daily
```

**Response 200:**
```json
{
  "date": "YYYY-MM-DD",
  "bookings": [
    {
      "_id": "ObjectId",
      "user": { "_id": "ObjectId", "name": "string", "phone": "string", "email": "string" },
      "tests": [ { "_id": "ObjectId", "name": "string", "price": "number" } ],
      "labAssistant": { "_id": "ObjectId", "name": "string", "phone": "string" },
      "slot": { "start": "HH:MM", "end": "HH:MM" },
      "status": "string",
      "collectionType": "string",
      "totalAmount": "number"
    }
  ]
}
```

---

### 12.2 List All Bookings (Paginated)

```
GET /api/partner/bookings
```

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `status` | string | No | `PENDING` \| `CONFIRMED` \| `COLLECTED` \| `COMPLETED` \| `CANCELLED` |
| `page` | integer | No | Default 1 |
| `limit` | integer | No | Default 20 |

**Response 200:** `{ "bookings": [...], "total", "page", "limit" }`

---

### 12.3 Accept Booking

```
POST /api/partner/bookings/:id/accept
```

**URL params:** `id` — booking `_id`

**Response 200:** `{ "booking": { /* status: CONFIRMED */ } }`

**Transition:** PENDING → CONFIRMED  
**Error:** `INVALID_BOOKING_TRANSITION` (409) if not PENDING

---

### 12.4 Reject Booking

```
POST /api/partner/bookings/:id/reject
```

**URL params:** `id` — booking `_id`

**Request body:**
```json
{
  "reason": "string (optional)"
}
```

**Response 200:** `{ "booking": { /* status: CANCELLED */ } }`

**Transition:** pre-collection (PENDING, CONFIRMED, ASSISTANT_ASSIGNED, ON_THE_WAY) → CANCELLED. After collection: `409 INVALID_BOOKING_TRANSITION` (only a Labzy admin can cancel a collected booking).

---

### 12.5 Reassign Lab Assistant

```
POST /api/partner/bookings/:id/reassign
```

**URL params:** `id` — booking `_id`

**Request body:**
```json
{
  "assistantId": "string (required)"
}
```

**Response 200:** `{ "booking": { /* updated with new labAssistant */ } }`

---

### 12.6 Upload Report File

```
POST /api/partner/reports/upload
Content-Type: multipart/form-data
```

**Form fields:**
| Field | Type | Required | Notes |
|---|---|---|---|
| `file` | file | Yes | PDF only, max 10 MB |
| `bookingId` | string | No | |

**Response 200:**
```json
{
  "uri": "string (Firebase Storage path — save this for the next step)",
  "checksum": "string (SHA256 hex)"
}
```

> This endpoint only uploads the file. You must then call **12.7** to attach it to a booking.

---

### 12.7 Link Report to Booking

```
POST /api/partner/bookings/:id/report
```

**URL params:** `id` — booking `_id`

**Request body:**
```json
{
  "uri": "string (required — the storage path from 12.6; must be under reports/<this booking id>/, no '..' or '\\', else 400 VALIDATION_ERROR)",
  "checksum": "string (required — SHA256 hex from 12.6)",
  "testId": "string (optional — defaults to first test in booking)"
}
```

**Response 201:**
```json
{
  "report": {
    "_id": "ObjectId",
    "booking": "ObjectId",
    "test": "ObjectId",
    "file": {
      "uri": "string",
      "storageProvider": "FIREBASE",
      "checksum": "string"
    },
    "issuedAt": "ISO date string",
    "isAccessible": "boolean",
    "createdAt": "ISO date string",
    "updatedAt": "ISO date string"
  }
}
```

**Side effect:** Booking status is automatically set to COMPLETED.

---

### 12.8 List Lab Assistants

```
GET /api/partner/assistants
GET /api/partner/assistants?includeInactive=true   (owner only)
```

By default only active assistants are returned. `includeInactive=true` also returns deactivated ones for the owner; it is ignored for receptionists.

**Response 200:**
```json
{
  "assistants": [
    {
      "_id": "ObjectId",
      "lab": "ObjectId",
      "name": "string",
      "phone": "string",
      "availability": {
        "monday": "boolean",
        "tuesday": "boolean",
        "wednesday": "boolean",
        "thursday": "boolean",
        "friday": "boolean",
        "saturday": "boolean",
        "sunday": "boolean"
      },
      "isActive": "boolean",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ]
}
```

---

### 12.9 Create Lab Assistant

```
POST /api/partner/assistants
```

**Request body:**
```json
{
  "name": "string (required)",
  "phone": "string (optional)",
  "userId": "string (optional)"
}
```

**Response 201:** `{ "assistant": { /* assistant object */ } }`

---

### 12.10 Update Lab Assistant

```
PUT /api/partner/assistants/:id
```

**URL params:** `id` — assistant `_id`

**Request body:** (all optional)
```json
{
  "name": "string",
  "phone": "string"
}
```

**Response 200:** `{ "assistant": { /* updated object */ } }`

---

### 12.11 Set Assistant Availability

```
PUT /api/partner/assistants/:id/availability
```

**URL params:** `id` — assistant `_id`

**Request body:**
```json
{
  "monday": "boolean",
  "tuesday": "boolean",
  "wednesday": "boolean",
  "thursday": "boolean",
  "friday": "boolean",
  "saturday": "boolean",
  "sunday": "boolean"
}
```

**Response 200:** `{ "assistant": { /* updated object */ } }`

---

### 12.12 Analytics — Overview

```
GET /api/partner/analytics/overview
```

**Response 200:**
```json
{
  "totalBookings": "number",
  "completedBookings": "number",
  "cancelledBookings": "number",
  "totalRevenue": "number",
  "topTests": [
    { "name": "string", "count": "number" }
  ]
}
```

---

### 12.13 Analytics — Revenue Over Time

Owner only. `from` and `to` are calendar days (`YYYY-MM-DD`) in IST: `from` starts at 00:00 IST and `to` includes the whole day. Daily buckets (`_id`) are IST days.

```
GET /api/partner/analytics/revenue
```

**Query params:**
| Param | Type | Required | Notes |
|---|---|---|---|
| `from` | string | No | `YYYY-MM-DD` |
| `to` | string | No | `YYYY-MM-DD` |

**Response 200:**
```json
{
  "revenue": [
    {
      "_id": "YYYY-MM-DD",
      "revenue": "number",
      "count": "number"
    }
  ]
}
```

---

### 12.14 Analytics — Peak Slots

```
GET /api/partner/analytics/slots
```

**Response 200:**
```json
{
  "peakSlots": [
    { "_id": "HH:MM", "count": "number" }
  ]
}
```

---

### 12.15 Customer Booking History

```
GET /api/partner/customers/:customerId/history
```

**URL params:** `customerId` — user `_id`

**Response 200:**
```json
{
  "bookings": [
    {
      "_id": "ObjectId",
      "tests": [ { "_id": "ObjectId", "name": "string", "price": "number" } ],
      "report": { /* report object or null */ },
      "status": "string",
      "createdAt": "ISO date string",
      "updatedAt": "ISO date string"
    }
  ]
}
```

---

### 12.16 Working with several branches: `X-Lab-Id`

An owner can run several labs ("branches"). Every `/api/partner/*` request acts on one lab, chosen with the **`X-Lab-Id`** request header (a lab `_id`).

| Caller | Behaviour |
|---|---|
| Owner with one active lab | Header optional |
| Owner with several active labs | Header **required**, otherwise `400 LAB_SELECTION_REQUIRED` |
| Owner, header = a lab they don't own / unknown / malformed | `404 LAB_NOT_FOUND` |
| Receptionist | Pinned to their own branch. The header may be omitted; naming any other lab is `404 LAB_NOT_FOUND` |

`GET /api/partner/labs` (owner only) lists the owner's branches for the switcher: `{ "labs": [{ "_id", "name", "onboardingStatus", "bookingsPausedForDues" }] }`.

Browsers must be allowed to send the header: the backend's CORS config lists `Authorization`, `Content-Type` and `X-Lab-Id` as allowed request headers, and the dashboard's origin must be in `CORS_ORIGINS`.

### 12.17 Roles on `/api/partner/*` and the owner-hidden pricing rule

| Area | LAB_OWNER | LAB_RECEPTIONIST |
|---|---|---|
| `GET /partner/today`, `/partner/bookings`, `/partner/bookings/daily`, `/partner/bookings/:id`, booking actions (accept, reject, mark-collected, mark-processing, payment-received, reassign), report upload/link, `GET /partner/bookings/:id/reports/:reportId/url`, `/partner/tat-board`, `GET /partner/assistants` | yes | yes (own branch) |
| `GET /partner/lab` | full dashboard view | owner-safe view (12.18) |
| `GET /partner/tests`, `/partner/packages`, `/partner/package-templates` | yes | yes (read only) |
| Catalog writes, lab profile/hours/policy/payment/KYC/submit, assistants create/update/availability, analytics, earnings, ledger, statements, staff, `/partner/labs` | yes | **403** |

**Owner-hidden pricing.** Lab owners and their staff never see Labzy's commission. Booking payloads under `/api/partner/*` carry a `pricing` object with only `labPrice`, `collectionFee`, `convenienceFee`, `couponDiscount`, `labEarns` ("You earn") and `patientPays` ("Collect from patient"). `commission`, `commissionRate` and `owedToLabzy` are never returned on any partner endpoint (bookings, ledger, statements, lab). Money amounts are whole rupees. Statements show totals including `dueToLabzy` ("Due to Labzy"). Bookings made before pricing snapshots existed have no `pricing` field.

### 12.18 Lab onboarding and settings

A lab is `DRAFT`, then (owner submits) `SUBMITTED`, then (Labzy admin reviews in AdminJS) `APPROVED` or `REJECTED`. Only `APPROVED` labs are visible to patients. A `REJECTED` lab can be edited and submitted again; a `SUBMITTED` lab can't be edited (`409 LAB_UNDER_REVIEW`). Bodies are strict: unknown keys (for example `onboardingStatus`, `isVerified`, `commissionRate`) are a `400`.

| Method and path | Role | Description |
|---|---|---|
| `POST /api/partner/lab` | owner | Create a DRAFT lab (also how a branch is added). Body: `name`, `address{line1,line2?,city,state,zipCode}`, `location{lat,lng}`, `phone?`. `201 { lab }` |
| `GET /api/partner/lab` | owner, receptionist | Owner: `{ lab }` full dashboard view (including `onboardingStatus`, `kyc`, `payoutBank`; never `commissionRate`). Receptionist: owner-safe view of their own branch only: name, address, location, phone, email, hours, slot matrix, photos, description, amenities, policy, status flags. No `payoutBank`, no KYC review fields, no `commissionRate` |
| `PUT /api/partner/lab` | owner | Profile: `name`, `phone`, `email`, `description`, `offerText`, `amenities`, `address`, `location` (at least one) |
| `PUT /api/partner/lab/hours` | owner | `openingHours` (per weekday `{open, close, isClosed}`) and/or `slotMatrix {duration, intervalMinutes, maxBookingsPerSlot}` |
| `PUT /api/partner/lab/policy` | owner | `homeCollectionFee`, `homeCollectionWaiverAbove`, `cancellationFee`, `cancellationCutoffHours`, `noShowFee` |
| `PUT /api/partner/lab/payment` | owner | `upiId` (required), `upiName`. On an APPROVED lab, changes to name, address, location and UPI are logged and Labzy admins are notified |
| `POST /api/partner/lab/kyc` | owner | `multipart/form-data`: `type` (`LAB_LICENCE`, `NABL`, `OWNER_ID`, `PAN`, `OTHER`) then `file` (max 10 MB). `201` |
| `POST /api/partner/lab/submit` | owner | Submit for review. `422 ONBOARDING_INCOMPLETE` with a `missing` list if something is required first |

### 12.19 Catalog: tests and packages (owner writes, staff read)

Prices are whole rupees above zero and `mrp >= price`; otherwise `400 INVALID_PRICE`. Writes are refused while the lab is under review.

| Method and path | Role | Description |
|---|---|---|
| `GET /api/partner/tests` | owner, receptionist | The lab's tests |
| `POST /api/partner/tests` | owner | Body: `name`, `price`, `mrp`, `turnaroundHours`, `sampleType` (`Blood`, `Urine`, `Stool`, `Swab`, `Imaging`, `Other`), `homeCollection` (all required); `catalogCode`, `fastingHours`, `description` optional. A duplicate active `catalogCode` is `409` |
| `PUT /api/partner/tests/:id` | owner | Same fields |
| `PATCH /api/partner/tests/:id/active` | owner | `{ isActive }` |
| `GET /api/partner/packages` | owner, receptionist | The lab's health packages |
| `POST /api/partner/packages` | owner | `name`, `tests` (ids of the lab's own tests), `price`, `mrp`; `description` optional |
| `PUT /api/partner/packages/:id` | owner | Same fields |
| `PATCH /api/partner/packages/:id/active` | owner | `{ isActive }` |
| `GET /api/partner/package-templates` | owner, receptionist | Platform package templates a lab can adopt |
| `POST /api/partner/package-templates/:id/adopt` | owner | `{ price, mrp }`: creates the lab's own copy |

### 12.20 Earnings, ledger and statements (owner)

Labzy's model is `LAB_COLLECTS`: the lab collects the full amount from the patient and owes Labzy its commission plus the convenience fee. The weekly **Statement of dues** (never a tax invoice) runs Monday 00:00 to next Monday 00:00 IST and is due 7 days after the week ends; dues overdue past the grace period pause new bookings for the lab (`bookingsPausedForDues`). A patient app that still sends `paymentMethod: "ONLINE"` is treated as `PAY_AT_LAB`.

| Endpoint | Description |
|---|---|
| `GET /api/partner/earnings/summary?all=false` | `{ thisWeek{periodStart,bookings,collectFromPatients,labEarned,dueToLabzy}, balance, oldestUnpaidDueDate, oldestUnpaidStatementId, bookingsPausedForDues, labzyUpi{upiId,name} }`. With `all=true`: `{ branches[], totals }` across all of the owner's branches |
| `GET /api/partner/ledger?from&to&page&limit` | `{ entries, total, page, limit }`. `from`/`to` are IST calendar days (`to` includes the whole day). Booking rows carry `patientPays` and `labEarns`; other rows carry `amount` and `dueToLabzy`. Kept-fee rows (`KEPT_FEE_COMMISSION`) always show `label`/`note` "Cancellation fee kept" |
| `GET /api/partner/statements?page&limit` | `{ statements, total, ... }` |
| `GET /api/partner/statements/:id` | `{ statement, entries }` (statement totals include `dueToLabzy`) |
| `GET /api/partner/statements/:id/pdf` | `Accept: application/json` gives `{ url }` (short-lived signed URL); otherwise a `302` to it. Regenerated if missing; `503 PDF_UNAVAILABLE` if it can't be prepared or signed |
| `POST /api/partner/statements/:id/mark-paid` | Body `{ amount, utr }` (whole rupees, UTR 6-30 letters/digits). Records the owner's claim; Labzy confirms or rejects it in AdminJS (a rejection clears the claim and notifies the owner, event `DUES_PAYMENT_REJECTED`). A second claim while one is pending is `409 PAYMENT_ALREADY_PENDING` |

`thisWeek` counts only entries not yet attached to a statement. A fee the lab keeps (`POST /api/partner/bookings/:id/payment-received` on a no-show or a patient-cancelled booking) adds Labzy's commission on that fee; a lab rejection, a system cancel or an `ONLINE` booking records the payment but adds nothing.

### 12.21 Report signed URL

```
GET /api/partner/bookings/:id/reports/:reportId/url
```
Roles: LAB_OWNER, LAB_RECEPTIONIST. The booking must belong to the acting lab and the report to that booking (otherwise `404`). **Response 200:** `{ "url": "https://..." }`, a short-lived signed link to the report PDF. If storage can't produce a signed link: `503 REPORT_UNAVAILABLE`. A stored report whose path is not under `reports/<booking id>/` is never signed (`404`).

### 12.22 Bookings payload additions

`GET /api/partner/today` (`requests`), `/api/partner/bookings` and `/api/partner/bookings/daily` return, per booking, `collectedAt` (ISO time the sample was collected, or `null`) and `tests[]` populated with `{ _id, name, price, turnaroundHours }`.

### 12.23 AdminJS (Labzy staff, `/admin`)

Not part of the public API; used by Labzy admins.
- **Lab**: list shows `onboardingStatus` and `bookingsPausedForDues`; `commissionRate` is editable; record actions **Approve**, **Reject** (uses the "KYC review note" saved on the lab first) and **Override pause (7 days)**.
- **Statement**: filter by status; record actions **Confirm payment** (confirms the amount the owner reported in `pendingPayment`), **Reject payment claim** (clears `pendingPayment`, tells the owner to check the UTR; service `rejectPaymentClaim`) and **Waive** (refused with `409` while a payment claim is pending — confirm or reject it first — or when the statement is part paid — use an ADJUSTMENT instead).
- **Booking**: record action **Cancel after collection** (only on `COLLECTED`; reason from the booking's `cancelReason`, else generated). This is the only way to cancel a collected booking; it writes the `BOOKING_REVERSAL`. The service `cancelCollectedBooking({ bookingId, adminId, reason, keptFee? })` also records a fee the lab kept, exactly like payment-received (commission on the fee only).
- **LedgerEntry**: list/show only; **New** can only create an `ADJUSTMENT` (amount: + owes Labzy, - credit).
- **LabChangeLog**: read-only audit of edits to approved labs.
- **PlatformSettings**: edit commission rate, convenience fee, grace days and Labzy's UPI id; changes apply immediately.
- **DuesOverview**: lab, balance, oldest unpaid due date, paused.

### 12.24 Deploy order (lab onboarding backfill)

Public listings and booking now require `onboardingStatus: 'APPROVED'`. Existing production labs have no status until backfilled, so **before merging/deploying this branch**, against production:

1. `node scripts/backfillLabOnboarding.js --dry-run` — check what it would change.
2. `node scripts/backfillLabOnboarding.js` — apply it.
3. Deploy, then run `node scripts/backfillLabOnboarding.js` once more to catch labs created in between.

---

## 13. Role Reference

| Role | Description | Key Permissions |
|---|---|---|
| `CUSTOMER` | End-user booking tests | Create bookings, manage subscriptions, view own reports |
| `LAB_OWNER` | Lab administrator | Accept/reject bookings, upload reports, manage assistants, catalog, onboarding, earnings and statements, analytics, staff |
| `LAB_RECEPTIONIST` | Branch front desk | Day-to-day booking work, report upload, read catalog and own lab view, for their own branch only (12.17) |
| `LAB_ASSISTANT` | Field staff | (Assigned to bookings; limited API access) |
| `ADMIN` | Platform administrator | Full access |

A user can hold multiple roles simultaneously (e.g., a user could be both CUSTOMER and LAB_OWNER).

---

## 14. Common Data Shapes

### Address Object
```json
{
  "_id": "ObjectId",
  "label": "string (e.g. Home, Office)",
  "line1": "string",
  "line2": "string",
  "city": "string",
  "state": "string",
  "zipCode": "string",
  "country": "string"
}
```

### GeoJSON Point
```json
{
  "type": "Point",
  "coordinates": [longitude, latitude]
}
```
> Note: GeoJSON stores coordinates as `[longitude, latitude]`, not `[latitude, longitude]`.

### Slot Object
```json
{
  "start": "HH:MM",
  "end": "HH:MM"
}
```

### Booking Statuses
`PENDING` → `CONFIRMED` → `COLLECTED` → `COMPLETED`  
Pre-collection (`PENDING`, `CONFIRMED`, `ASSISTANT_ASSIGNED`, `ON_THE_WAY`) → `CANCELLED`; `COLLECTED` → `CANCELLED` by Labzy admin only


### Subscription Frequencies
| Value | Next booking calculated as |
|---|---|
| `WEEKLY` | +7 days |
| `MONTHLY` | +1 calendar month |
| `CUSTOM` | +`customIntervalDays` days |

### Report Upload Flow (two-step)
1. `POST /api/partner/reports/upload` — uploads PDF, returns `{ uri, checksum }`
2. `POST /api/partner/bookings/:id/report` — links file to booking using `uri` + `checksum`

---

*Generated for AI-assisted frontend integration — Labzy Backend v1*
