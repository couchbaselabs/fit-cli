# fit-cli-role — the role fit-cli (human and CI) assumes for all its AWS/EC2/SSM
# work.

module "trusted_repos" {
  source = "../shared/trusted-repos"
}

resource "aws_iam_role" "fit_cli_role" {
  name        = "fit-cli-role"
  path        = "/"
  description = "Managed by Terraform in couchbaselabs/fit-cli (terraform/fit-cli-role.tf) - don't edit directly in the console, changes will be overwritten."

  max_session_duration = 43200

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = "arn:aws:iam::958525475024:oidc-provider/token.actions.githubusercontent.com"
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }
          StringLike = {
            # Both subject forms - see ../shared/trusted-repos for why newer repos send
            # the immutable one carrying the numeric owner and repo IDs.  Each repo is
            # in exactly one of these lists, so the 2048-char policy limit isn't spent
            # on bare entries that can never match.
            "token.actions.githubusercontent.com:sub" = concat(
              [for r in module.trusted_repos.legacy_repos : "repo:${r}:*"],
              [for r in module.trusted_repos.immutable_repos : "repo:${r}:*"],
            )
          }
        }
      },
      {
        Effect = "Allow"
        Principal = {
          Federated = "arn:aws:iam::958525475024:oidc-provider/token.actions.githubusercontent.com"
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        # Allow specific user forks here.  The matrix of SDK members * SDK repos is too much to allow all of them,
        # plus fit-cli GHAs are generally minimal and just call a shared fit-cli GHA so don't really need testing anyway.
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud"   = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:actor" = "programmatix"
          }
          StringLike = {
            "token.actions.githubusercontent.com:sub" = "repo:programmatix/couchbase-jvm-clients:*"
          }
        }
      },
      {
        # Any principal in cb-sdk - IAM users and SSO roles alike - can assume this, with no
        # sts:AssumeRole grant of its own (see SECRETS3).
        Effect = "Allow"
        Principal = {
          AWS = "*"
        }
        Action = "sts:AssumeRole"
        Condition = {
          StringEquals = {
            "aws:PrincipalAccount" = "958525475024"
          }
        }
      },
    ]
  })
}

resource "aws_iam_role_policy" "fit_cli_ec2_permissions" {
  name = "FitCliEc2PermissionsPolicy"
  role = aws_iam_role.fit_cli_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "FitCliEc2Permissions"
        Effect = "Allow"
        Action = [
          "ec2:DescribeInstances",
          "ec2:DescribeImages",
          "ec2:DescribeVpcs",
          "ec2:RunInstances",
          "ec2:CreateKeyPair",
          "ec2:DescribeKeyPairs",
          "ec2:CreateTags",
          "ec2:TerminateInstances",
          "ec2:DescribeSecurityGroups",
          "ec2:CreateSecurityGroup",
          "ec2:AuthorizeSecurityGroupIngress",
          "ec2:DeleteKeyPair",
          "ec2:DeleteSecurityGroup",
          "ec2:DescribeVpcEndpoints",
          "ec2:CreateVpcEndpoint",
          "ec2:ModifyVpcEndpoint",
          "ec2:DeleteVpcEndpoints",
          "route53:AssociateVPCWithHostedZone",
          "ssm:SendCommand",
          "ssm:GetCommandInvocation",
          "ssm:DescribeInstanceInformation",
          "ssm:StartSession",
        ]
        Resource = "*"
      },
      {
        # Scoped to just the fit-cli/* secrets this role actually reads (github token,
        # gerrit ssh key, rosa creds, capella/results env creds - see environments.json5
        # and src/fit/util/config.ts). Secrets Manager appends a random suffix to ARNs,
        # hence the wildcard after the name prefix.
        Sid      = "FitCliSecretsPermissions"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:*:958525475024:secret:fit-cli/*"
      },
      {
        Sid    = "FitCliS3Permissions"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
        ]
        Resource = "arn:aws:s3:::fit-cli/*"
      },
      {
        # ListBucket applies to the bucket itself, not its objects.
        Sid      = "FitCliS3ListBucket"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = "arn:aws:s3:::fit-cli"
      },
      {
        # Needed so fit-cli can attach fit-cli-ssm-instance-role's instance profile when
        # launching EC2 instances (ec2:RunInstances with IamInstanceProfile).
        Sid      = "FitCliPassSsmInstanceRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = aws_iam_role.fit_cli_ssm_instance_role.arn
      },
      {
        # For ensureSsmLogGroup's self-provisioning (create/set retention) and SsmTarget's
        # reading of SendCommand output via CloudWatch Logs. Scoped to just the one log
        # group fit-cli uses for SSM command output.
        Sid    = "FitCliSsmOutputLogGroup"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:PutRetentionPolicy",
          "logs:FilterLogEvents",
          "logs:DeleteLogStream",
        ]
        Resource = "arn:aws:logs:*:958525475024:log-group:/fit-cli/ssm-command-output:*"
      },
      {
        # logs:DescribeLogGroups doesn't support resource-level restriction in IAM (AWS
        # always evaluates it against "*"), so it can't be scoped like the statement above.
        Sid      = "FitCliDescribeLogGroups"
        Effect   = "Allow"
        Action   = "logs:DescribeLogGroups"
        Resource = "*"
      },
      {
        # cbdinocluster's docker DNS, for the Analytics situational DNS tests: it publishes the
        # cluster's nodes as A records in the cb-sdk.bemdas.com zone (environments.json5's
        # aws.dnsHostname). Scoped to just that zone.
        Sid    = "FitCliRoute53DnsRecords"
        Effect = "Allow"
        Action = [
          "route53:ListResourceRecordSets",
          "route53:ChangeResourceRecordSets",
          "route53:GetChange",
        ]
        Resource = [
          "arn:aws:route53:::hostedzone/Z087818626SHQ2NFHTTWS",
          "arn:aws:route53:::change/*",
        ]
      },
      {
        # route53:ListHostedZones doesn't support resource-level restriction in IAM (AWS always
        # evaluates it against "*"), so it can't be scoped like the statement above.
        Sid      = "FitCliRoute53ListHostedZones"
        Effect   = "Allow"
        Action   = "route53:ListHostedZones"
        Resource = "*"
      },
    ]
  })
}
