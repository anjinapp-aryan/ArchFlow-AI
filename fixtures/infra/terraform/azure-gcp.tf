# Self-authored fixture: Azure web app with SQL and Redis, plus a GCP data pipeline.
provider "azurerm" {
  features {}
}
provider "google" {
  project = "demo-project"
}

resource "azurerm_resource_group" "rg" {
  name     = "shop-rg"
  location = "westeurope"
}

resource "azurerm_virtual_network" "vnet" {
  name                = "shop-vnet"
  address_space       = ["10.1.0.0/16"]
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
}

resource "azurerm_subnet" "app" {
  name                 = "app"
  resource_group_name  = azurerm_resource_group.rg.name
  virtual_network_name = azurerm_virtual_network.vnet.name
  address_prefixes     = ["10.1.1.0/24"]
}

resource "azurerm_service_plan" "plan" {
  name                = "shop-plan"
  resource_group_name = azurerm_resource_group.rg.name
  location            = azurerm_resource_group.rg.location
  os_type             = "Linux"
  sku_name            = "P1v3"
}

resource "azurerm_linux_web_app" "web" {
  name                      = "shop-web"
  resource_group_name       = azurerm_resource_group.rg.name
  location                  = azurerm_resource_group.rg.location
  service_plan_id           = azurerm_service_plan.plan.id
  https_only                = true
  virtual_network_subnet_id = azurerm_subnet.app.id
  app_settings = {
    REDIS_HOST = azurerm_redis_cache.cache.hostname
    SQL_SERVER = azurerm_mssql_server.sql.fully_qualified_domain_name
    QUEUE      = azurerm_servicebus_queue.orders.name
  }
}

resource "azurerm_mssql_server" "sql" {
  name                          = "shop-sql"
  resource_group_name           = azurerm_resource_group.rg.name
  location                      = azurerm_resource_group.rg.location
  version                       = "12.0"
  administrator_login           = "sqladmin"
  administrator_login_password  = var.sql_password
  public_network_access_enabled = false
  minimum_tls_version           = "1.2"
}

resource "azurerm_mssql_database" "orders" {
  name      = "orders"
  server_id = azurerm_mssql_server.sql.id
  sku_name  = "S1"
  zone_redundant = true
}

resource "azurerm_redis_cache" "cache" {
  name                = "shop-cache"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  capacity            = 1
  family              = "C"
  sku_name            = "Standard"
  minimum_tls_version = "1.2"
}

resource "azurerm_servicebus_namespace" "bus" {
  name                = "shop-bus"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  sku                 = "Standard"
}

resource "azurerm_servicebus_queue" "orders" {
  name         = "orders"
  namespace_id = azurerm_servicebus_namespace.bus.id
}

resource "azurerm_role_assignment" "web_bus" {
  scope        = azurerm_servicebus_namespace.bus.id
  principal_id = azurerm_linux_web_app.web.identity[0].principal_id
}

variable "sql_password" {
  type      = string
  sensitive = true
}

# --- GCP ---
resource "google_compute_network" "vpc" {
  name                    = "pipeline"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "main" {
  name          = "main"
  ip_cidr_range = "10.2.0.0/20"
  network       = google_compute_network.vpc.id
}

resource "google_pubsub_topic" "events" {
  name = "events"
}

resource "google_cloud_run_v2_service" "ingest" {
  name     = "ingest"
  location = "europe-west1"
  template {
    containers {
      image = "europe-docker.pkg.dev/demo/ingest:1.4"
      env {
        name  = "TOPIC"
        value = google_pubsub_topic.events.id
      }
    }
    vpc_access {
      network_interfaces {
        subnetwork = google_compute_subnetwork.main.id
      }
    }
  }
}

resource "google_cloudfunctions2_function" "worker" {
  name     = "worker"
  location = "europe-west1"
  event_trigger {
    pubsub_topic = google_pubsub_topic.events.id
  }
  service_config {
    environment_variables = {
      BUCKET = google_storage_bucket.archive.name
    }
  }
}

resource "google_storage_bucket" "archive" {
  name     = "demo-archive"
  location = "EU"
  encryption {
    default_kms_key_name = "projects/demo/locations/eu/keyRings/r/cryptoKeys/k"
  }
}

resource "google_sql_database_instance" "analytics" {
  name             = "analytics"
  database_version = "POSTGRES_15"
  settings {
    tier = "db-custom-2-7680"
    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.vpc.id
    }
  }
}

resource "google_bigquery_dataset" "warehouse" {
  dataset_id = "warehouse"
}

resource "google_project_iam_member" "worker" {
  project = "demo-project"
  role    = "roles/pubsub.subscriber"
  member  = "serviceAccount:worker@demo.iam.gserviceaccount.com"
}

resource "acme_widget_factory" "mystery" {
  name = "mystery"
}
