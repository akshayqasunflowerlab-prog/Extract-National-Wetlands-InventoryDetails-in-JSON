
pipeline {
    agent any

    options {
        timestamps()
        disableConcurrentBuilds()
    }

    stages {

        stage('Checkout') {
            steps {
                echo 'Checking out GitHub repository'
                checkout scm
            }
        }

        stage('Install Dependencies') {
            steps {
                echo 'Installing Node dependencies'
                bat 'node --version'
                bat 'npm --version'
                bat 'npm ci'
            }
        }

        stage('Install Playwright Browser') {
            steps {
                echo 'Installing Chromium'
                bat 'npx playwright install chromium'
            }
        }

        stage('Execute Playwright Tests') {
            steps {
                echo 'Running Playwright test suite'
                bat 'npx playwright test'
            }
        }
    }

    post {
        always {
            echo 'Publishing Playwright HTML Report'

            publishHTML(target: [
                reportName: 'Playwright Automation Report',
                reportDir: 'playwright-report',
                reportFiles: 'index.html',
                keepAll: true,
                alwaysLinkToLastBuild: true,
                allowMissing: true
            ])
            
            junit(
            testResults: 'test-results/e2e-junit.xml',
            allowEmptyResults: true
        )
            archiveArtifacts(
                artifacts: 'playwright-report/**, test-results/**',
                allowEmptyArchive: true
            )
        }

        success {
            echo 'Playwright execution completed successfully!'
        }

        failure {
            echo 'Playwright execution failed. Check the test logs.'
        }

        cleanup {
            echo 'Pipeline execution completed.'
        }
    }
}
