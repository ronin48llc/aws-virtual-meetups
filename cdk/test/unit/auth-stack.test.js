const { App } = require('aws-cdk-lib');
const { Template, Match } = require('aws-cdk-lib/assertions');
const { AuthStack } = require('../../lib/auth-stack');

describe('AuthStack', () => {
  let template;

  beforeAll(() => {
    const app = new App();
    const stack = new AuthStack(app, 'TestAuthStack');
    template = Template.fromStack(stack);
  });

  describe('User Pool with email verification', () => {
    test('creates a User Pool with auto-verify email enabled', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        AutoVerifiedAttributes: ['email'],
      });
    });

    test('creates a User Pool with email as sign-in alias', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        UsernameAttributes: ['email'],
      });
    });

    test('creates a User Pool with self sign-up enabled', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        AdminCreateUserConfig: {
          AllowAdminCreateUserOnly: false,
        },
      });
    });

    test('creates a User Pool with email required', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Schema: Match.arrayWith([
          Match.objectLike({
            Name: 'email',
            Required: true,
            Mutable: true,
          }),
        ]),
      });
    });

    test('creates a User Pool with email-only account recovery', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        AccountRecoverySetting: {
          RecoveryMechanisms: [
            {
              Name: 'verified_email',
              Priority: 1,
            },
          ],
        },
      });
    });
  });

  describe('Advanced Security Features (anti-abuse)', () => {
    test('enables Advanced Security Mode AUDIT for adaptive authentication', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        UserPoolAddOns: {
          AdvancedSecurityMode: 'AUDIT',
        },
      });
    });

    test('creates risk configuration attachment for compromised credentials', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolRiskConfigurationAttachment', {
        ClientId: 'ALL',
        CompromisedCredentialsRiskConfiguration: {
          Actions: {
            EventAction: 'BLOCK',
          },
        },
      });
    });

    test('creates risk configuration with account takeover protection', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolRiskConfigurationAttachment', {
        AccountTakeoverRiskConfiguration: {
          Actions: {
            HighAction: {
              EventAction: 'BLOCK',
              Notify: true,
            },
            MediumAction: {
              EventAction: 'MFA_IF_CONFIGURED',
              Notify: true,
            },
            LowAction: {
              EventAction: 'NO_ACTION',
              Notify: false,
            },
          },
        },
      });
    });
  });

  describe('Custom attributes', () => {
    test('defines custom:role attribute with correct constraints', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Schema: Match.arrayWith([
          Match.objectLike({
            Name: 'role',
            AttributeDataType: 'String',
            StringAttributeConstraints: {
              MinLength: '4',
              MaxLength: '9',
            },
          }),
        ]),
      });
    });

    // Issue #91: custom:role is the authorization claim. Ideally it would be
    // immutable so a user can't UpdateUserAttributes themselves to organizer.
    // The deployed pool created the attribute as mutable, and Cognito does not
    // allow flipping `mutable` on an existing custom attribute without a pool
    // migration — so the pool stays mutable:true and self-elevation is blocked
    // at the API layer instead (admin-api gates on custom:role=organizer, #93;
    // and the WS connect verifies role against ownership, #83). This guard
    // asserts the current deployed shape; the API-layer enforcement is what
    // actually prevents privilege escalation.
    test('custom:role attribute mutability matches the deployed pool (API-layer enforced)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Schema: Match.arrayWith([
          Match.objectLike({
            Name: 'role',
            Mutable: true,
          }),
        ]),
      });
    });
  });

  describe('App Client with correct auth flows', () => {
    test('creates an App Client with SRP auth flow enabled', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        ExplicitAuthFlows: Match.arrayWith([
          'ALLOW_USER_SRP_AUTH',
          'ALLOW_REFRESH_TOKEN_AUTH',
        ]),
      });
    });

    test('a changed email address must be confirmed before it is used', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
      });
    });

    test('people can set only their email and name, never their role', () => {
      // custom:role decides who is an organizer. If it were writable, anyone
      // could promote themselves with one UpdateUserAttributes call.
      const [client] = Object.values(template.findResources('AWS::Cognito::UserPoolClient'));
      expect([...client.Properties.WriteAttributes].sort()).toEqual(['email', 'name']);
    });

    test('creates an App Client without a client secret', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        GenerateSecret: false,
      });
    });

    test('creates an App Client with prevent user existence errors', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        PreventUserExistenceErrors: 'ENABLED',
      });
    });

    test('App Client has explicit token validity overrides (issue #44)', () => {
      // CDK normalizes everything to minutes in the synthesized template:
      //   id/access: Duration.hours(1) -> 60 minutes.
      //   refresh:   Duration.days(14) -> 20160 minutes (14 * 24 * 60).
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        IdTokenValidity: 60,
        AccessTokenValidity: 60,
        RefreshTokenValidity: 20160,
        TokenValidityUnits: Match.objectLike({
          IdToken: 'minutes',
          AccessToken: 'minutes',
          RefreshToken: 'minutes',
        }),
      });
    });

    // Issue #99: CDK's default OAuth config (implicit + code grants, scope
    // aws.cognito.signin.user.admin, callback https://example.com) is dead
    // surface on this platform — the frontend uses SRP exclusively. The
    // assertions below trip if a future change re-introduces those defaults.
    test('App Client has OAuth disabled (#99)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        AllowedOAuthFlowsUserPoolClient: false,
      });
    });

    test('App Client does NOT emit an AllowedOAuthFlows property (#99)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        AllowedOAuthFlows: Match.absent(),
      });
    });

    test('App Client does NOT emit AllowedOAuthScopes (#99)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        AllowedOAuthScopes: Match.absent(),
      });
    });

    test('App Client does NOT emit a placeholder CallbackURLs entry (#99)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        CallbackURLs: Match.absent(),
      });
    });
  });

  describe('Admin API Lambda for user account management', () => {
    test('creates an Admin API Lambda function', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'VirtualMeetup-AdminApi-dev',
        Runtime: 'nodejs20.x',
        Handler: 'index.handler',
        Timeout: 30,
      });
    });

    test('Admin API Lambda has USER_POOL_ID environment variable', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'VirtualMeetup-AdminApi-dev',
        Environment: {
          Variables: Match.objectLike({
            USER_POOL_ID: Match.anyValue(),
          }),
        },
      });
    });

    test('Admin API Lambda has Cognito admin permissions', () => {
      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: Match.arrayWith([
                'cognito-idp:AdminDisableUser',
                'cognito-idp:AdminEnableUser',
                'cognito-idp:AdminGetUser',
              ]),
            }),
          ]),
        },
      });
    });
  });

  describe('CloudFormation outputs', () => {
    test('exports User Pool ID', () => {
      template.hasOutput('UserPoolId', {
        Export: { Name: 'VirtualMeetupUserPoolId-dev' },
      });
    });

    test('exports User Pool Client ID', () => {
      template.hasOutput('UserPoolClientId', {
        Export: { Name: 'VirtualMeetupUserPoolClientId-dev' },
      });
    });

    test('exports Identity Pool ID', () => {
      template.hasOutput('IdentityPoolId', {
        Export: { Name: 'VirtualMeetupIdentityPoolId-dev' },
      });
    });
  });

  describe('Password policy (issue #34)', () => {
    test('User Pool MinimumLength is 12 (NIST SP 800-63B)', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Policies: Match.objectLike({
          PasswordPolicy: Match.objectLike({
            MinimumLength: 12,
          }),
        }),
      });
    });

    test('User Pool requires lowercase + uppercase + digits', () => {
      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Policies: Match.objectLike({
          PasswordPolicy: Match.objectLike({
            RequireLowercase: true,
            RequireUppercase: true,
            RequireNumbers: true,
          }),
        }),
      });
    });
  });
});

describe('SES email configuration gate', () => {
  const { App } = require('aws-cdk-lib');
  const { Template } = require('aws-cdk-lib/assertions');
  const { AuthStack } = require('../../lib/auth-stack');
  const ENV = { account: '123456789012', region: 'us-east-1' };

  test('default: Cognito email service (SES sandbox-safe)', () => {
    const app = new App();
    const template = Template.fromStack(new AuthStack(app, 'A', { env: ENV }));
    const pools = template.findResources('AWS::Cognito::UserPool');
    const emailConfig = Object.values(pools)[0].Properties.EmailConfiguration;
    expect(emailConfig && emailConfig.EmailSendingAccount).not.toBe('DEVELOPER');
  });

  test('-c sesEmailEnabled=true switches to the SES identity', () => {
    const app = new App({ context: { sesEmailEnabled: 'true', domainName: 'example.com' } });
    const template = Template.fromStack(new AuthStack(app, 'A', { env: ENV }));
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      EmailConfiguration: {
        EmailSendingAccount: 'DEVELOPER',
        From: 'AWS Virtual Meetups <noreply@example.com>',
      },
    });
    const [pool] = Object.values(template.findResources('AWS::Cognito::UserPool'));
    expect(JSON.stringify(pool.Properties.EmailConfiguration.SourceArn)).toMatch(/:identity\/example\.com"/);
  });

  test('sesEmailEnabled without domainName refuses to synth', () => {
    const app = new App({ context: { sesEmailEnabled: 'true' } });
    expect(() => new AuthStack(app, 'A', { env: ENV })).toThrow(/domainName/);
  });
});
