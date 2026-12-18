CREATE TABLE public_ip_history (
  objid               BIGINT NOT NULL AUTO_INCREMENT,
  entry_date          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  hostname            VARCHAR(255) NOT NULL,
  ip_address          VARCHAR(45) NOT NULL,
  previous_ip_address VARCHAR(45) DEFAULT NULL,
  last_observed       DATETIME NOT NULL,
  last_api_success    DATETIME DEFAULT NULL,
  notification_date   DATETIME DEFAULT NULL,
  PRIMARY KEY (objid),
  KEY idx_hostname_objid (hostname, objid),
  KEY idx_ip_address (ip_address),
  KEY idx_entry_date (entry_date)
);
