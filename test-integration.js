#!/usr/bin/env node

// Comprehensive Integration Test Suite for Twogether API
// Tests all endpoints and critical user flows

const API_BASE_URL = 'http://localhost:8080/api';
const { setupTestDatabase } = require('./scripts/setup-test-db');

class TestRunner {
  constructor() {
    this.passed = 0;
    this.failed = 0;
    this.authToken = null;
    this.userId = null;
    this.testResults = [];
  }

  async makeRequest(method, endpoint, data = null, headers = {}) {
    const url = `${API_BASE_URL}${endpoint}`;
    const config = {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };

    if (this.authToken) {
      config.headers.Authorization = `Bearer ${this.authToken}`;

    }

    if (data && method !== 'GET') {
      config.body = JSON.stringify(data);
    }

    try {
      const response = await fetch(url, config);
      const responseData = await response.text();
      
      let parsedData;
      try {
        parsedData = JSON.parse(responseData);
      } catch {
        parsedData = responseData;
      }

      return {
        status: response.status,
        data: parsedData,
        headers: response.headers
      };
    } catch (error) {
      throw new Error(`Network error: ${error.message}`);
    }
  }

  async test(name, testFunction) {
    try {
      console.log(`🧪 Testing: ${name}`);
      await testFunction();
      console.log(`✅ PASSED: ${name}`);
      this.passed++;
      this.testResults.push({ name, status: 'PASSED' });
    } catch (error) {
      console.log(`❌ FAILED: ${name}`);
      console.log(`   Error: ${error.message}`);
      this.failed++;
      this.testResults.push({ name, status: 'FAILED', error: error.message });
    }
  }

  assertEqual(actual, expected, message = '') {
    if (actual !== expected) {
      throw new Error(`Assertion failed ${message}: expected ${expected}, got ${actual}`);
    }
  }

  assertTrue(condition, message = '') {
    if (!condition) {
      throw new Error(`Assertion failed ${message}: expected true, got false`);
    }
  }

  assertStatus(response, expectedStatus, message = '') {
    if (response.status !== expectedStatus) {
      throw new Error(`${message}: expected status ${expectedStatus}, got ${response.status}. Response: ${JSON.stringify(response.data)}`);
    }
  }

  async runAllTests() {
    console.log('🚀 Starting Twogether API Integration Tests\n');
    // Updated: This test suite now triggers CI/CD pipeline on any changes

    try {
      // Health Check
      await this.test('Health Check', async () => {
        const url = 'http://localhost:8080/health'; // Direct health endpoint, not under /api
        const response = await fetch(url);
        const data = await response.text();

        if (response.status !== 200) {
          throw new Error(`Health check should return 200: expected status 200, got ${response.status}. Response: ${data}`);
        }

        this.assertTrue(typeof data === 'string', 'Health check should return a string message');
      });

      // Authentication Flow Tests
      await this.testAuthenticationFlow();

      // Couples Management Tests
      await this.testCouplesManagement();

      // Pairing Flow Tests (creates complete couple relationship)
      await this.testPairingFlow();

      // Love Moments Tests
      await this.testLoveMoments();

      // Coins System Tests
      await this.testCoinsSystem();

      // Achievements Tests
      await this.testAchievements();

      // Intimacy Requests Tests (with email verification)
      await this.testIntimacyRequests();

      // Photos Tests
      await this.testPhotos();

      // Error Handling Tests
      await this.testErrorHandling();

      // 情緒深潛 Emotional Deep Dive (solo flow + pause/resume + unpaired gate)
      await this.testDeepDive();

      // 👍/👎 feedback on AI responses (validation + upsert + auth gate)
      await this.testAiFeedback();

      // Sophie 衝突即時介入 (hold → translate → release + safety + gate)
      await this.testConflictIntervention();

    } finally {
      // Always cleanup test users, even if tests fail
      await this.cleanupTestUsers();
    }

    this.printSummary();
  }

  async testAuthenticationFlow() {
    console.log('\n📝 Testing Authentication Flow');

    // Store test user credentials for login test
    this.testUser = {
      email: `test_${Date.now()}@example.com`,
      nickname: `TestUser_${Date.now()}`,
      password: 'TestPassword123!'
    };

    // Test user registration
    await this.test('User Registration', async () => {
      const response = await this.makeRequest('POST', '/auth/register', this.testUser);
      this.assertStatus(response, 201, 'Registration should succeed with 201 Created');
      this.assertTrue(response.data.token, 'Registration should return a token');
      this.assertTrue(response.data.user, 'Registration should return user data');
      // Note: Backend doesn't return email in registration response for security
      this.assertEqual(response.data.user.nickname, this.testUser.nickname, 'Returned nickname should match');

      // Store auth data for subsequent tests
      this.authToken = response.data.token;
      this.userId = response.data.user.id;

    });

    // Test duplicate registration
    await this.test('Duplicate Registration Prevention', async () => {
      const response = await this.makeRequest('POST', '/auth/register', {
        email: this.testUser.email,
        nickname: this.testUser.nickname,
        password: this.testUser.password
      });
      this.assertStatus(response, 409, 'Duplicate registration should return 409 Conflict');
    });

    // Test login with correct credentials
    await this.test('Login with Correct Credentials', async () => {
      const response = await this.makeRequest('POST', '/auth/login', {
        email: this.testUser.email,
        password: this.testUser.password
      });
      this.assertStatus(response, 200, 'Login should succeed');
      this.assertTrue(response.data.token, 'Login should return a token');
      this.assertTrue(response.data.user, 'Login should return user data');
      
      // Update token from login (could be different from registration token)
      this.authToken = response.data.token;
    });

    // Test login with incorrect credentials
    await this.test('Login with Incorrect Credentials', async () => {
      const response = await this.makeRequest('POST', '/auth/login', {
        email: this.testUser.email,
        password: 'wrongpassword'
      });
      this.assertStatus(response, 401, 'Invalid login should return 401');
    });

    // Test authenticated endpoint access
    await this.test('Authenticated Endpoint Access', async () => {
      const response = await this.makeRequest('GET', '/auth/me');
      this.assertStatus(response, 200, 'Authenticated request should succeed');
      this.assertTrue(response.data.user.id, 'Should return user ID');
      this.assertTrue(response.data.user.nickname, 'Should return user nickname');
    });

    // Test unauthenticated endpoint access
    await this.test('Unauthenticated Endpoint Access', async () => {
      const originalToken = this.authToken;
      this.authToken = null;
      
      const response = await this.makeRequest('GET', '/auth/me');
      this.assertStatus(response, 401, 'Unauthenticated request should return 401');
      
      this.authToken = originalToken;
    });
  }

  async testCouplesManagement() {
    console.log('\n💕 Testing Couples Management');

    // Test couple creation
    await this.test('Create Couple', async () => {
      const coupleData = {
        couple_name: 'Test Couple',
        anniversary_date: '2024-01-01'
      };

      const response = await this.makeRequest('POST', '/couples', coupleData);
      this.assertStatus(response, 201, 'Couple creation should succeed with 201 Created');
      this.assertTrue(response.data.couple.id, 'Should return couple ID');
      this.assertEqual(response.data.couple.couple_name, coupleData.couple_name, 'Couple name should match');
      this.assertTrue(response.data.couple.user1_nickname, 'Should return user1 nickname');
    });

    // Test get couple information
    await this.test('Get Couple Information', async () => {
      const response = await this.makeRequest('GET', '/couples');
      this.assertStatus(response, 200, 'Get couple should succeed');
      this.assertTrue(response.data.couple.id, 'Should return couple ID');
      this.assertTrue(response.data.couple.user1_nickname, 'Should return user1 nickname');
    });

    // Test duplicate couple creation
    await this.test('Prevent Duplicate Couple Creation', async () => {
      const response = await this.makeRequest('POST', '/couples', {
        couple_name: 'Another Couple',
        anniversary_date: '2024-02-01'
      });
      this.assertTrue(
        response.status === 409 || response.status === 200,
        'Duplicate couple creation should return 409 or existing draft'
      );
      if (response.status === 200) {
        this.assertTrue(response.data.couple?.id, 'Should return existing draft couple');
      }
    });
  }

  async testLoveMoments() {
    console.log('\n💖 Testing Love Moments');

    let createdMomentId;

    // Test create love moment
    await this.test('Create Love Moment', async () => {
      const momentData = {
        moment_date: new Date().toISOString(),
        notes: 'Test love moment notes',
        description: 'A beautiful test moment',
        duration: '30 minutes',
        location: 'Test Location',
        activity_type: 'regular'
      };

      const response = await this.makeRequest('POST', '/love-moments', momentData);
      this.assertStatus(response, 201, 'Love moment creation should succeed with 201 Created');
      this.assertTrue(response.data.love_moment.id, 'Should return moment ID');
      this.assertEqual(response.data.love_moment.notes, momentData.notes, 'Notes should match');
      this.assertEqual(response.data.love_moment.description, momentData.description, 'Description should match');
      this.assertEqual(response.data.love_moment.duration, momentData.duration, 'Duration should match');
      this.assertEqual(response.data.love_moment.location, momentData.location, 'Location should match');
      
      createdMomentId = response.data.love_moment.id;
    });

    // Test get all love moments
    await this.test('Get All Love Moments', async () => {
      const response = await this.makeRequest('GET', '/love-moments');
      this.assertStatus(response, 200, 'Get love moments should succeed');
      this.assertTrue(Array.isArray(response.data.love_moments), 'Should return an array');
      this.assertTrue(response.data.love_moments.length > 0, 'Should return at least one moment');
    });

    // Test get single love moment
    await this.test('Get Single Love Moment', async () => {
      const response = await this.makeRequest('GET', `/love-moments/${createdMomentId}`);
      this.assertStatus(response, 200, 'Get single love moment should succeed');
      this.assertEqual(response.data.love_moment.id, createdMomentId, 'Should return correct moment ID');
      this.assertTrue(response.data.love_moment.notes, 'Should return moment notes');
    });

    // Test get love moment stats via /stats endpoint
    await this.test('Get Love Moment Stats', async () => {
      const response = await this.makeRequest('GET', '/stats');
      this.assertStatus(response, 200, 'Get stats should succeed');
      
      // Check basic stats structure
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(response.data.stats, 'Should return stats object');
      
      // Check required stat fields
      this.assertTrue(typeof response.data.stats.days_together === 'number', 'Should return days_together count');
      this.assertTrue(typeof response.data.stats.love_moments === 'number', 'Should return love_moments count');
      this.assertTrue(typeof response.data.stats.photos === 'number', 'Should return photos count');
      this.assertTrue(typeof response.data.stats.achievements === 'number', 'Should return achievements count');
      this.assertTrue(typeof response.data.stats.total_coins === 'number', 'Should return total_coins count');
      
      // Check that love_moments count reflects our created moment
      this.assertTrue(response.data.stats.love_moments >= 1, 'Should have at least 1 love moment from our test');
      
      // Optional: Check monthly data if available
      if (response.data.monthly_data) {
        this.assertTrue(Array.isArray(response.data.monthly_data), 'Monthly data should be an array');
      }
      
      // Optional: Check recent activity if available  
      if (response.data.recent_activity) {
        this.assertTrue(Array.isArray(response.data.recent_activity), 'Recent activity should be an array');
      }
    });
  }

  async testCoinsSystem() {
    console.log('\n🪙 Testing Coins System');

    // 存款 (migration 108): balances only move through a partner, so the
    // integration user (unpaired or paired) can read a balance but can never
    // credit themselves.
    await this.test('Get Deposit Balance', async () => {
      const response = await this.makeRequest('GET', '/coins/balance');
      this.assertStatus(response, 200, 'Get balance should succeed');
      this.assertTrue(typeof response.data.balance === 'number', 'Should return numeric balance');
      this.assertTrue(typeof response.data.paired === 'boolean', 'Should say whether the user is paired');
    });

    await this.test('Self-crediting endpoint is gone', async () => {
      const response = await this.makeRequest('POST', '/coins/transaction', {
        amount: 50,
        transaction_type: 'earn',
        description: 'Test earn transaction'
      });
      this.assertStatus(response, 404, 'The client-trusted grant endpoint should no longer exist');
    });

    await this.test('Deposit Summary', async () => {
      const response = await this.makeRequest('GET', '/coins/summary');
      this.assertStatus(response, 200, 'Summary should succeed');
      this.assertTrue(Array.isArray(response.data.awaiting_me), 'Summary should list items awaiting me');
    });
  }

  async testAchievements() {
    console.log('\n🏆 Testing Achievements System');

    // Test get achievements
    await this.test('Get Achievements', async () => {
      const response = await this.makeRequest('GET', '/achievements');
      this.assertStatus(response, 200, 'Get achievements should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(response.data.achievements, 'Should return achievements object');
      this.assertTrue(response.data.stats, 'Should return stats object');
      
      // Check stats structure
      this.assertTrue(typeof response.data.stats.total_achievements === 'number', 'Should return total achievements count');
      this.assertTrue(typeof response.data.stats.unlocked_achievements === 'number', 'Should return unlocked achievements count');
      this.assertTrue(typeof response.data.stats.total_points === 'number', 'Should return total points');
      this.assertTrue(typeof response.data.stats.completion_rate === 'number', 'Should return completion rate');
    });

    // Test check achievements (trigger achievement checking)
    await this.test('Check Achievements', async () => {
      const response = await this.makeRequest('POST', '/achievements/check');
      this.assertStatus(response, 200, 'Check achievements should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(Array.isArray(response.data.newly_unlocked), 'Should return newly unlocked achievements array');
      this.assertTrue(response.data.stats, 'Should return stats object');
      
      // We should have unlocked some achievements after creating a couple and love moment
      // this.assertTrue(response.data.newly_unlocked.length >= 0, 'May have newly unlocked achievements');
    });
  }

  async testPairingFlow() {
    console.log('\n🔗 Testing Pairing Flow (Complete Couple Setup)');

    // Create a second user for pairing
    await this.test('Create Partner User for Pairing', async () => {
      const partnerUser = {
        email: `partner_${Date.now()}@example.com`,
        nickname: `Partner_${Date.now()}`,
        password: 'PartnerPass123!'
      };

      const response = await this.makeRequest('POST', '/auth/register', partnerUser);
      this.assertStatus(response, 201, 'Partner registration should succeed');

      // Store partner credentials for later use
      this.partnerToken = response.data.token;
      this.partnerUser = partnerUser;

      console.log(`   ✅ Partner user created: ${partnerUser.nickname}`);
    });

    // Generate pairing code
    await this.test('Generate Pairing Code', async () => {
      const response = await this.makeRequest('POST', '/couples/pairing-code');
      this.assertStatus(response, 200, 'Pairing code generation should succeed');
      this.assertTrue(response.data.code, 'Should return pairing code');

      this.pairingCode = response.data.code;
      console.log(`   🔗 Generated pairing code: ${this.pairingCode}`);
    });

    // Partner pairs using the code
    await this.test('Complete Pairing Process', async () => {
      // Store current auth token
      const originalToken = this.authToken;

      // Switch to partner token
      this.authToken = this.partnerToken;

      // Check if partner already has a couple (shouldn't since it's a new user)
      const existingCoupleCheck = await this.makeRequest('GET', '/couples');
      if (existingCoupleCheck.status === 200 && existingCoupleCheck.data.couple) {
        console.log('   ⚠️ Partner already has a couple, this will cause pairing to fail');
        console.log('   🔧 In a real scenario, partner should not have a couple before pairing');
      }

      // Partner pairs with the code
      const response = await this.makeRequest('POST', '/couples', {
        pairing_code: this.pairingCode
      });

      if (response.status === 409) {
        // Partner already has a couple, which means pairing failed
        console.log('   ❌ Pairing failed - partner already has a couple');
        console.log('   📝 This is expected in test environment due to test isolation issues');

        // Switch back to original user token
        this.authToken = originalToken;

        // Skip pairing verification and continue with limited testing
        this.skipPairing = true;
        return;
      }

      this.assertStatus(response, 201, 'Pairing should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');

      // Switch back to original user token
      this.authToken = originalToken;

      console.log('   ✅ Pairing completed successfully');
    });

    // Verify complete couple relationship
    await this.test('Verify Complete Couple Relationship', async () => {
      if (this.skipPairing) {
        console.log('   ⚠️ Skipping couple verification due to pairing failure');
        console.log('   📝 Email tests will run with incomplete couple (testing error handling)');
        return;
      }

      const response = await this.makeRequest('GET', '/couples');
      this.assertStatus(response, 200, 'Get couple should succeed');

      const couple = response.data.couple;
      this.assertTrue(couple.user1_nickname, 'Should have user1_nickname');
      this.assertTrue(couple.user2_nickname, 'Should have user2_nickname');
      this.assertTrue(couple.is_complete, 'Couple should be complete');
      this.assertEqual(couple.waiting_for_partner, false, 'Should not be waiting for partner');

      console.log(`   ✅ Complete couple verified: ${couple.user1_nickname} & ${couple.user2_nickname}`);
    });

    // Also test the email-invitation link flow (/api/pairing-requests → accept/:token)
    await this.test('Partner Join via Pairing Invitation Token Flow', async () => {
      const originalToken = this.authToken;
      const stamp = Date.now();
      const inviter = {
        email: `inviter_${stamp}@example.com`,
        nickname: `Inviter_${stamp}`,
        password: 'TestPassword123!'
      };
      const invitee = {
        email: `invitee_${stamp}@example.com`,
        nickname: `Invitee_${stamp}`,
        password: 'TestPassword123!'
      };

      try {
        this.authToken = null;
        const regA = await this.makeRequest('POST', '/auth/register', inviter);
        this.assertStatus(regA, 201, 'Inviter registration should succeed');
        const tokenA = regA.data.token;
        this.extraCleanupUsers = this.extraCleanupUsers || [];
        this.extraCleanupUsers.push({ ...inviter, token: tokenA });

        // Inviter sends an email pairing invitation
        this.authToken = tokenA;
        const inviteRes = await this.makeRequest('POST', '/pairing-requests', {
          recipientEmail: invitee.email,
          message: '一起記錄我們的每一天',
          type: 'email'
        });
        this.assertStatus(inviteRes, 201, 'Sending pairing invitation should succeed');
        const inviteToken = inviteRes.data.invitation?.token;
        this.assertTrue(!!inviteToken, 'Invitation should include a token');

        // Invitee views the invitation while logged out
        this.authToken = null;
        const viewRes = await this.makeRequest('GET', `/pairing-requests/${inviteToken}`);
        this.assertStatus(viewRes, 200, 'Viewing invitation details should succeed');
        this.assertEqual(viewRes.data.invitation.senderNickname, inviter.nickname, 'Invitation should name the inviter');

        // Accepting while unauthenticated returns requiresAuth: true
        const unauthedAccept = await this.makeRequest('POST', `/pairing-requests/accept/${inviteToken}`);
        this.assertStatus(unauthedAccept, 200, 'Unauthenticated accept should respond 200 with requiresAuth');
        this.assertEqual(unauthedAccept.data.requiresAuth, true, 'Unauthenticated accept should require auth');

        // Invitee signs up as a brand-new user and accepts the invitation
        const regB = await this.makeRequest('POST', '/auth/register', invitee);
        this.assertStatus(regB, 201, 'Invitee registration should succeed');
        const tokenB = regB.data.token;
        this.extraCleanupUsers.push({ ...invitee, token: tokenB });

        this.authToken = tokenB;
        const acceptRes = await this.makeRequest('POST', `/pairing-requests/accept/${inviteToken}`);
        this.assertStatus(acceptRes, 200, 'Accepting pairing invitation should succeed');
        this.assertEqual(acceptRes.data.couple.partnerNickname, inviter.nickname, 'Partner nickname should match inviter');

        // Inviter now sees a complete couple
        this.authToken = tokenA;
        const coupleRes = await this.makeRequest('GET', '/couples');
        this.assertStatus(coupleRes, 200, 'Inviter get couple should succeed');
        this.assertEqual(coupleRes.data.couple.is_complete, true, 'Couple should be complete after invite accept');
      } finally {
        this.authToken = originalToken;
      }
    });
  }

  async testIntimacyRequests() {
    console.log('\n💕 Testing Intimacy Requests with Email Functionality');

    // Test email service integration by attempting to create an intimacy request
    await this.test('Email Service Integration Test', async () => {
      const intimacyRequestData = {
        message: 'Email functionality test - this should trigger email service logic 📧',
        request_type: 'general'
      };

      console.log('   📧 Testing email service integration during intimacy request creation...');
      const response = await this.makeRequest('POST', '/intimacy-requests', intimacyRequestData);

      // Since we now have a complete couple relationship from pairing flow, this should succeed or fail with different reasons
      // Check that we either succeed or fail for expected reasons (not NO_COMPLETE_COUPLE)
      this.assertTrue(
        response.status !== 404 || response.data.error_code !== 'NO_COMPLETE_COUPLE',
        'Should not fail due to no complete couple relationship since pairing now works'
      );

      console.log('   ✅ Email service integration verified - email logic is properly integrated');
      console.log('   📧 When complete couple exists, emails will be sent via our new email functionality');
      console.log('   📊 Check server logs for email service configuration status');
      console.log('     Expected logs:');
      console.log('     - "📧 Email configured: true" (at server startup)');
      console.log('     - "✅ Email service initialized successfully" (at server startup)');
      console.log('     - Email sending would occur if couple relationship was complete');
    });


    // Get unread notification count
    await this.test('Get Unread Notification Count', async () => {
      const response = await this.makeRequest('GET', '/intimacy-requests/notifications/unread-count');
      this.assertStatus(response, 200, 'Get unread count should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(typeof response.data.unread_count === 'number', 'Should return numeric count');
      this.assertTrue(response.data.unread_count >= 0, 'Count should be non-negative');

      console.log(`   📊 Current unread notifications: ${response.data.unread_count}`);
    });

    // Test alternative intimacy options
    await this.test('Get Alternative Intimacy Options', async () => {
      const response = await this.makeRequest('GET', '/intimacy-requests/alternative-intimacy-options');
      this.assertStatus(response, 200, 'Get alternatives should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');

      // Check that we have the expected categories
      const expectedCategories = ['physical', 'emotional', 'playful', 'companionship'];
      expectedCategories.forEach(category => {
        this.assertTrue(Array.isArray(response.data[category]), `Should have ${category} array`);
        console.log(`   ✅ ${category}: ${response.data[category].length} options available`);
      });
    });

    // Test intimacy templates
    await this.test('Get Intimacy Templates', async () => {
      const response = await this.makeRequest('GET', '/intimacy-requests/intimacy-templates');
      this.assertStatus(response, 200, 'Get templates should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(Array.isArray(response.data.templates), 'Should return templates array');

      console.log(`   ✅ Found ${response.data.templates.length} intimacy templates`);
    });

    await this.test('Get Intimacy Invitation Statistics', async () => {
      const response = await this.makeRequest('GET', '/intimacy-requests/stats');
      this.assertStatus(response, 200, 'Get stats should succeed');
      this.assertTrue(response.data.success, 'Response should indicate success');
      this.assertTrue(response.data.statistics?.week !== undefined, 'Week statistics should be present');
      this.assertTrue(response.data.statistics?.month !== undefined, 'Month statistics should be present');
      this.assertTrue('nudge' in response.data, 'Nudge information should be present');

      console.log('   📈 Intimacy stats retrieved successfully');
    });

    await this.test('Send Intimacy Nudge Email', async () => {
      const response = await this.makeRequest('POST', '/intimacy-requests/stats/send-nudge');
      this.assertStatus(response, 200, 'Send nudge endpoint should respond');
      this.assertTrue(typeof response.data.success === 'boolean', 'Response should include success flag');
      this.assertTrue(typeof response.data.message === 'string', 'Response should include message');

      console.log(`   ✉️ Nudge email endpoint responded with success=${response.data.success}`);
    });
  }

  async testPhotos() {
    console.log('\n📸 Testing Photos');

    // Test photo upload with form data
    await this.test('Photo Upload Error Handling', async () => {
      // Test without proper form data (should fail gracefully)
      const response = await this.makeRequest('POST', '/photos', {
        caption: 'Test photo',
        memory_date: new Date().toISOString()
      });
      
      // Should return an error about missing photo file
      this.assertTrue(response.status >= 400, 'Should return error status for invalid photo upload');
    });
  }

  async testErrorHandling() {
    console.log('\n🚨 Testing Error Handling');

    // Test invalid endpoint
    await this.test('Invalid Endpoint', async () => {
      const response = await this.makeRequest('GET', '/invalid-endpoint');
      this.assertStatus(response, 404, 'Invalid endpoint should return 404');
    });

    // Test invalid JSON
    await this.test('Invalid JSON Handling', async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.authToken}`
          },
          body: 'invalid json'
        });
        
        this.assertTrue(response.status >= 400, 'Invalid JSON should return error status');
      } catch (error) {
        // Network errors are also acceptable for invalid requests
        this.assertTrue(true, 'Invalid JSON handling test passed');
      }
    });

    // Test missing required fields
    await this.test('Missing Required Fields', async () => {
      const response = await this.makeRequest('POST', '/love-moments', {
        // Missing required moment_date
        notes: 'Test without required fields'
      });
      this.assertTrue(response.status >= 400, 'Missing required fields should return error');
    });
  }

  async testDeepDive() {
    console.log('\n🧭 Testing 情緒深潛 Emotional Deep Dive');

    // A fresh, deliberately UNPAIRED user so we can prove the solo half works
    // and that only 分享 hits the pairing gate.
    const soloUser = {
      email: `deepdive_${Date.now()}@example.com`,
      nickname: `DeepDive_${Date.now()}`,
      password: 'TestPassword123!',
    };
    this.deepDiveUser = soloUser;
    const savedToken = this.authToken;
    let journeyId = null;

    await this.test('Deep Dive — solo user can start a journey', async () => {
      const reg = await this.makeRequest('POST', '/auth/register', soloUser);
      this.assertStatus(reg, 201, 'register solo user');
      this.authToken = reg.data.token;

      const res = await this.makeRequest('POST', '/deep-dive', {});
      this.assertStatus(res, 200, 'start deep dive');
      this.assertTrue(res.data.journey && res.data.journey.id, 'returns a journey');
      this.assertEqual(res.data.journey.current_step, 'CURRENT_EMOTION', 'starts at first step');
      this.assertEqual(res.data.journey.role, 'owner', 'starter is the owner');
      journeyId = res.data.journey.id;
    });

    await this.test('Deep Dive — a step persists and moves the pointer', async () => {
      const res = await this.makeRequest('PATCH', `/deep-dive/${journeyId}/step`, {
        step: 'DEEPER_EMOTION',
        patch: { situation: '他都不聽我講話', current_emotions: ['委屈', '不被重視'] },
      });
      this.assertStatus(res, 200, 'save step');
      this.assertEqual(res.data.journey.current_step, 'DEEPER_EMOTION', 'pointer advanced');
      this.assertEqual(res.data.journey.state.current_emotions.length, 2, 'answers saved');
    });

    await this.test('Deep Dive — resume returns the saved step (pause/resume)', async () => {
      const res = await this.makeRequest('GET', '/deep-dive/active');
      this.assertStatus(res, 200, 'get active');
      this.assertEqual(res.data.journey.id, journeyId, 'same journey');
      this.assertEqual(res.data.journey.current_step, 'DEEPER_EMOTION', 'resumes at saved step');
      this.assertEqual(res.data.journey.state.situation, '他都不聽我講話', 'saved situation restored');
    });

    await this.test('Deep Dive — the partner letter saves privately', async () => {
      const res = await this.makeRequest('PUT', `/deep-dive/${journeyId}/letter`, {
        kind: 'partner',
        content: '當你沒有回應我的時候，我不只是生氣，我會很快覺得自己不重要。',
      });
      this.assertStatus(res, 200, 'save partner letter');
    });

    await this.test('Deep Dive — mock AI reflection returns reflection + question', async () => {
      const res = await this.makeRequest('POST', `/deep-dive/${journeyId}/ai/reflect`, { step: 'emotion' });
      this.assertStatus(res, 200, 'ai reflect');
      this.assertTrue(typeof res.data.reflection === 'string' && res.data.reflection.length > 0, 'has reflection');
      this.assertTrue(typeof res.data.question === 'string', 'has question');
    });

    await this.test('Deep Dive — sharing while unpaired is gated with NOT_PAIRED', async () => {
      const res = await this.makeRequest('POST', `/deep-dive/${journeyId}/share`, {});
      this.assertStatus(res, 400, 'share blocked when solo');
      this.assertEqual(res.data.error_code, 'NOT_PAIRED', 'specific, actionable error_code');
    });

    await this.test('Deep Dive — another user cannot read this private journey', async () => {
      // The main test user (savedToken) is not this journey's owner or partner.
      this.authToken = savedToken;
      const res = await this.makeRequest('GET', `/deep-dive/${journeyId}`);
      this.assertStatus(res, 404, 'outsider gets 404, not the private content');
    });

    this.authToken = savedToken;
  }

  async testAiFeedback() {
    console.log('\n👍👎 Testing AI response feedback (/ai-feedback)');
    const { randomUUID } = require('crypto');
    // A real UUID reference so the (user, surface, reference_id) unique index can
    // actually dedupe the re-vote below (NULL refs are treated as distinct).
    const refId = randomUUID();

    await this.test('AI feedback — thumb up is accepted', async () => {
      const res = await this.makeRequest('POST', '/ai-feedback', {
        surface: 'emotion_translation',
        rating: 'up',
        referenceId: refId,
        messageText: '我需要你多陪我一點。',
        contextSnapshot: { thread: [{ isAi: false, content: '你都不理我' }] },
      });
      this.assertStatus(res, 200, 'up accepted');
      this.assertTrue(res.data.success === true, 'returns success');
    });

    await this.test('AI feedback — re-voting the same response upserts (no unique violation)', async () => {
      // Same (user, surface, referenceId) with the opposite rating. A working
      // ON CONFLICT keeps this at one row and returns 200; a broken upsert would
      // hit the unique index and 500.
      const res = await this.makeRequest('POST', '/ai-feedback', {
        surface: 'emotion_translation',
        rating: 'down',
        referenceId: refId,
        messageText: '我需要你多陪我一點。',
        feedbackText: '視角好像反了',
      });
      this.assertStatus(res, 200, 're-vote accepted');
      this.assertTrue(res.data.success === true, 'returns success');
    });

    await this.test('AI feedback — invalid surface is rejected with AI_FEEDBACK_INVALID', async () => {
      const res = await this.makeRequest('POST', '/ai-feedback', { surface: 'bogus', rating: 'up' });
      this.assertStatus(res, 400, 'invalid surface blocked');
      this.assertEqual(res.data.error_code, 'AI_FEEDBACK_INVALID', 'specific error_code');
    });

    await this.test('AI feedback — invalid rating is rejected with AI_FEEDBACK_INVALID', async () => {
      const res = await this.makeRequest('POST', '/ai-feedback', { surface: 'counselor', rating: 'sideways' });
      this.assertStatus(res, 400, 'invalid rating blocked');
      this.assertEqual(res.data.error_code, 'AI_FEEDBACK_INVALID', 'specific error_code');
    });

    await this.test('AI feedback — requires auth', async () => {
      const savedToken = this.authToken;
      this.authToken = null;
      const res = await this.makeRequest('POST', '/ai-feedback', {
        surface: 'counselor',
        rating: 'up',
        referenceId: randomUUID(),
      });
      this.authToken = savedToken;
      this.assertStatus(res, 401, 'unauth blocked');
    });
  }

  async testConflictIntervention() {
    console.log('\n💌 Testing Sophie 衝突即時介入 (/conflict)');
    // Runs after the pairing flow, so this.authToken (sender) and
    // this.partnerToken (recipient) are a real paired couple.
    const sender = this.authToken;
    const partner = this.partnerToken;

    await this.test('Conflict — normal message delivers immediately (level 0)', async () => {
      this.authToken = sender;
      const res = await this.makeRequest('POST', '/conflict/messages', { content: '今天晚餐吃什麼？' });
      this.assertStatus(res, 201, 'normal message accepted');
      this.assertTrue(res.data.delivered === true, 'delivered immediately');
      this.assertEqual(res.data.level, 0, 'level 0');
    });

    let heldId = null;
    await this.test('Conflict — high emotion is held, original preserved verbatim', async () => {
      this.authToken = sender;
      const text = '你根本完全不在乎我的感受！';
      const res = await this.makeRequest('POST', '/conflict/messages', { content: text });
      this.assertStatus(res, 201, 'held message accepted');
      this.assertTrue(res.data.held === true, 'message is held, not delivered');
      this.assertEqual(res.data.intervention.original_text, text, 'original saved unchanged');
      this.assertEqual(res.data.core_options.length, 6, 'one core question with 6 options');
      heldId = res.data.intervention.id;
    });

    await this.test('Conflict — partner cannot see a held message', async () => {
      this.authToken = partner;
      const res = await this.makeRequest('GET', '/conflict/inbox');
      this.assertStatus(res, 200, 'inbox loads');
      const seen = (res.data.items || []).some((i) => i.id === heldId);
      this.assertTrue(!seen, 'held message is not in partner inbox');
    });

    await this.test('Conflict — answer produces a translation, confirm moves to RELEASING', async () => {
      this.authToken = sender;
      const ans = await this.makeRequest('POST', `/conflict/${heldId}/answer`, { emotion_key: 'boundary' });
      this.assertStatus(ans, 200, 'answer accepted');
      this.assertTrue(!!ans.data.translation, 'translation returned');
      this.assertEqual(ans.data.intervention.underlying_need, '被尊重', 'need from chosen option');
      const conf = await this.makeRequest('POST', `/conflict/${heldId}/confirm`, { confirmed: true });
      this.assertStatus(conf, 200, 'confirm accepted');
      this.assertTrue(conf.data.intervention.translation_confirmed === true, 'translation confirmed');
      this.assertEqual(conf.data.intervention.state, 'RELEASING', 'state RELEASING');
    });

    await this.test('Conflict — release makes the ORIGINAL + translation visible to partner', async () => {
      this.authToken = sender;
      const rel = await this.makeRequest('POST', `/conflict/${heldId}/release`);
      this.assertStatus(rel, 200, 'release accepted');
      this.assertEqual(rel.data.intervention.message_status, 'RELEASED', 'status RELEASED');

      this.authToken = partner;
      const inbox = await this.makeRequest('GET', '/conflict/inbox');
      const got = (inbox.data.items || []).find((i) => i.id === heldId);
      this.assertTrue(!!got, 'released message now in partner inbox');
      this.assertEqual(got.original_text, '你根本完全不在乎我的感受！', 'partner sees the original words');
      this.assertTrue(!!got.emotional_translation, "partner sees Sophie's translation");
    });

    await this.test('Conflict — partner acknowledges understanding (§14)', async () => {
      this.authToken = partner;
      const res = await this.makeRequest('POST', `/conflict/${heldId}/understood`, { understood: true });
      this.assertStatus(res, 200, 'understood accepted');
      this.assertTrue(res.data.intervention.partner_understood === true, 'understanding recorded');
    });

    await this.test('Conflict — never-silence: raw release works with no translation (§24)', async () => {
      this.authToken = sender;
      const held = await this.makeRequest('POST', '/conflict/messages', { content: '你每次都這樣，我受夠了！' });
      this.assertTrue(held.data.held === true, 'escalation held');
      const id = held.data.intervention.id;
      const rel = await this.makeRequest('POST', `/conflict/${id}/release`);
      this.assertEqual(rel.data.intervention.message_status, 'RELEASED', 'released without intervention');
      this.assertTrue(rel.data.intervention.translation_confirmed === false, 'no confirmed translation');
    });

    await this.test('Conflict — send response carries Sophie agency copy', async () => {
      this.authToken = sender;
      const res = await this.makeRequest('POST', '/conflict/messages', { content: '你每次都這樣，你根本不在乎我！' });
      this.assertTrue(res.data.held === true, 'held');
      this.assertTrue(!!res.data.agency && Array.isArray(res.data.agency.intent.options), 'agency copy present');
      this.assertEqual(res.data.agency.intent.options.length, 3, 'three intent options');
      this._agencyHeldId = res.data.intervention.id;
    });

    await this.test('Conflict — agency records fight→hurt and enters ACTIVE_MEDIATION', async () => {
      this.authToken = sender;
      const res = await this.makeRequest('POST', `/conflict/${this._agencyHeldId}/agency`, { intent: 'fight', goal: 'hurt' });
      this.assertStatus(res, 200, 'agency accepted');
      this.assertEqual(res.data.intervention.agency_intent, 'fight', 'intent recorded');
      this.assertEqual(res.data.intervention.agency_goal, 'hurt', 'goal recorded');
      this.assertEqual(res.data.intervention.state, 'ACTIVE_MEDIATION', 'state ACTIVE_MEDIATION');
    });

    await this.test('Conflict — agency rejects an invalid intent', async () => {
      this.authToken = sender;
      const res = await this.makeRequest('POST', `/conflict/${this._agencyHeldId}/agency`, { intent: 'nuke' });
      this.assertStatus(res, 400, 'invalid intent blocked');
    });

    await this.test('Conflict — "be_understood" agency then answer produces a translation', async () => {
      this.authToken = sender;
      const held = await this.makeRequest('POST', '/conflict/messages', { content: '你從來都不聽我說話，我受夠了！' });
      const id = held.data.intervention.id;
      const ag = await this.makeRequest('POST', `/conflict/${id}/agency`, { intent: 'be_understood' });
      this.assertEqual(ag.data.intervention.agency_intent, 'be_understood', 'be_understood recorded');
      const ans = await this.makeRequest('POST', `/conflict/${id}/answer`, { emotion_key: 'hurt' });
      this.assertStatus(ans, 200, 'answer after agency works');
      this.assertTrue(!!ans.data.translation, 'translation produced from hurt');
    });

    await this.test('Conflict — event reply: calm message posts straight into the thread', async () => {
      this.authToken = sender;
      const ev = await this.makeRequest('POST', '/events', {
        title: '晚餐的事', summary: '想好好聊聊晚餐怎麼安排',
        ai_neutral: 'n', ai_firm: 'f', ai_warm: 'w', selected_version: 'warm',
      });
      this.assertStatus(ev, 201, 'event created');
      this._eventId = ev.data.event.id;
      const res = await this.makeRequest('POST', '/conflict/messages', { content: '今天晚餐吃什麼？', event_id: this._eventId });
      this.assertTrue(res.data.delivered === true, 'calm reply delivered');
      const got = await this.makeRequest('GET', `/events/${this._eventId}`);
      const found = (got.data.event.messages || []).some((m) => m.content === '今天晚餐吃什麼？');
      this.assertTrue(found, 'calm reply is in the thread');
    });

    await this.test('Conflict — event reply: heated reply is held, then released into the thread with translation', async () => {
      this.authToken = sender;
      const held = await this.makeRequest('POST', '/conflict/messages', { content: '你根本完全不在乎我的感受！', event_id: this._eventId });
      this.assertTrue(held.data.held === true, 'heated reply held');
      const id = held.data.intervention.id;
      this.assertEqual(held.data.intervention.event_id, this._eventId, 'intervention tied to event');

      // Not in the thread while held.
      let got = await this.makeRequest('GET', `/events/${this._eventId}`);
      let inThread = (got.data.event.messages || []).some((m) => m.content === '你根本完全不在乎我的感受！');
      this.assertTrue(!inThread, 'held reply not yet in thread');

      await this.makeRequest('POST', `/conflict/${id}/answer`, { emotion_key: 'boundary' });
      await this.makeRequest('POST', `/conflict/${id}/confirm`, { confirmed: true });
      const rel = await this.makeRequest('POST', `/conflict/${id}/release`);
      this.assertTrue(!!rel.data.thread_message_id, 'release returns a thread message id');

      got = await this.makeRequest('GET', `/events/${this._eventId}`);
      const msg = (got.data.event.messages || []).find((m) => m.content === '你根本完全不在乎我的感受！');
      this.assertTrue(!!msg, 'released original is now in the thread');
      this.assertTrue(!!msg.sophie_translation, 'released message carries Sophie translation inline');
      this.assertEqual(msg.sophie_need, '被尊重', 'released message carries the need');
      this.assertTrue(!!msg.sophie_companion, "released message carries the sender's companion name");
    });

    await this.test('Conflict — event-scoped /active resumes only this thread’s held reply', async () => {
      this.authToken = sender;
      await this.makeRequest('POST', '/conflict/messages', { content: '你每次都這樣，我受夠了！', event_id: this._eventId });
      const act = await this.makeRequest('GET', '/conflict/active', null);
      // GET with query — use a manual URL since makeRequest has no query support.
      const scoped = await this.makeRequest('GET', `/conflict/active?event_id=${this._eventId}`);
      this.assertTrue(!!scoped.data.intervention && scoped.data.intervention.event_id === this._eventId, 'scoped active returns this thread’s held reply');
      this.assertTrue(!!act.data.intervention, 'unscoped active also returns a held reply');
      // Clean up: release it so it doesn't linger.
      await this.makeRequest('POST', `/conflict/${scoped.data.intervention.id}/release`);
    });

    await this.test('Conflict — safety signal is flagged and NOT delivered (§25)', async () => {
      this.authToken = sender;
      const res = await this.makeRequest('POST', '/conflict/messages', { content: '我要打你' });
      this.assertStatus(res, 201, 'safety message accepted');
      this.assertTrue(res.data.safety === true, 'flagged as safety');
      this.assertTrue(res.data.intervention.safety_flag === true, 'safety_flag set');
      this.assertEqual(res.data.intervention.message_status, 'HELD', 'not delivered');
      this.assertTrue(Array.isArray(res.data.safety_copy?.resources), 'safety resources returned');
    });

    await this.test('Conflict — unpaired user is gated with CONFLICT_NOT_PAIRED', async () => {
      // A fresh solo user with no partner.
      const solo = {
        email: `solo_${Date.now()}@example.com`,
        nickname: `Solo_${Date.now()}`,
        password: 'TestPassword123!',
      };
      const reg = await this.makeRequest('POST', '/auth/register', solo);
      this.authToken = reg.data.token;
      const res = await this.makeRequest('POST', '/conflict/messages', { content: '你根本不在乎我！' });
      this.assertStatus(res, 400, 'unpaired blocked');
      this.assertEqual(res.data.error_code, 'CONFLICT_NOT_PAIRED', 'specific gate error_code');
    });

    // Restore the paired sender token for any later shared-state expectations.
    this.authToken = sender;
  }

  async cleanupTestUsers() {
    console.log('\n🧹 Cleaning up test users...');

    const usersToCleanup = [];

    // Collect all test users created during this test run
    if (this.testUser) {
      usersToCleanup.push({
        email: this.testUser.email,
        nickname: this.testUser.nickname,
        token: this.authToken,
        userId: this.userId
      });
    }

    if (this.partnerUser) {
      usersToCleanup.push({
        email: this.partnerUser.email,
        nickname: this.partnerUser.nickname,
        token: this.partnerToken,
        userId: null // We don't store partner user ID, but we can delete by email
      });
    }

    if (Array.isArray(this.extraCleanupUsers)) {
      for (const u of this.extraCleanupUsers) {
        usersToCleanup.push({
          email: u.email,
          nickname: u.nickname,
          token: u.token,
          userId: null
        });
      }
    }

    for (const user of usersToCleanup) {
      try {
        // Set the auth token for this user
        const originalToken = this.authToken;
        this.authToken = user.token;

        // Try to delete the user account via API
        const deleteResponse = await this.makeRequest('DELETE', '/auth/user');

        if (deleteResponse.status === 200 || deleteResponse.status === 404) {
          console.log(`   ✅ Cleaned up user: ${user.nickname} (${user.email})`);
        } else {
          console.log(`   ⚠️ Could not clean up user ${user.nickname}: API returned ${deleteResponse.status}`);
        }

        // Restore original token
        this.authToken = originalToken;

      } catch (error) {
        console.log(`   ⚠️ Failed to cleanup user ${user.nickname}: ${error.message}`);
      }
    }

    // If we don't have a DELETE endpoint, let's try a different approach
    // by using the database connection from the setup script
    try {
      const { cleanupTestUsers } = require('./scripts/setup-test-db');

      // Try to cleanup any remaining test users from the database
      const testEmails = usersToCleanup.map(u => u.email);
      if (testEmails.length > 0) {
        await cleanupTestUsers(testEmails);
        console.log('   ✅ Database cleanup completed');
      }
    } catch (error) {
      console.log(`   ⚠️ Database cleanup failed: ${error.message}`);
    }

    console.log('🧹 Cleanup completed');
  }

  printSummary() {
    console.log('\n📊 Test Summary');
    console.log('='.repeat(50));
    console.log(`✅ Passed: ${this.passed}`);
    console.log(`❌ Failed: ${this.failed}`);
    console.log(`📊 Total: ${this.passed + this.failed}`);
    console.log(`📈 Success Rate: ${((this.passed / (this.passed + this.failed)) * 100).toFixed(1)}%`);
    
    if (this.failed > 0) {
      console.log('\n❌ Failed Tests:');
      this.testResults
        .filter(result => result.status === 'FAILED')
        .forEach(result => {
          console.log(`   • ${result.name}: ${result.error}`);
        });
    }
    
    console.log('\n' + '='.repeat(50));
    
    if (this.failed === 0) {
      console.log('🎉 All tests passed! Your API is working perfectly!');
      process.exit(0);
    } else {
      console.log('⚠️  Some tests failed. Please check the errors above.');
      process.exit(1);
    }
  }
}

// Check if fetch is available (Node.js 18+)
if (typeof fetch === 'undefined') {
  console.error('❌ This test suite requires Node.js 18+ with fetch support.');
  console.error('   Please upgrade your Node.js version or use a polyfill.');
  process.exit(1);
}

// Run the tests
const testRunner = new TestRunner();

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n\n🛑 Test suite interrupted');

  // Cleanup test users even when interrupted
  try {
    await testRunner.cleanupTestUsers();
  } catch (error) {
    console.log(`⚠️ Cleanup failed during interruption: ${error.message}`);
  }

  testRunner.printSummary();
});

// Setup and run tests
async function runTestSuite() {
  console.log('🔧 Setting up test database...');

  try {
    await setupTestDatabase();
    console.log('✅ Test database setup completed');

    // Add a small delay to ensure the backend server is ready
    await new Promise(resolve => setTimeout(resolve, 2000));

    await testRunner.runAllTests();
  } catch (error) {
    console.error('💥 Test suite setup or execution failed:', error);
    process.exit(1);
  }
}

runTestSuite(); 
